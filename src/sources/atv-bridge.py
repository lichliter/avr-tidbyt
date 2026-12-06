#!/usr/bin/env python3
"""Minimal pyatv bridge for avr-tidbyt (pair | read | watch)."""

import asyncio
import json
import os
import signal
import sys
import threading
import time

_cleanup_timed_out = False


class BridgeError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def clean_str(value):
    return value.strip() if isinstance(value, str) else ""


def state_name(device_state):
    if device_state is None:
        return "idle"
    name = getattr(device_state, "name", None)
    return str(name or device_state).strip().lower()


def classify_error(exc):
    if isinstance(exc, BridgeError):
        return (exc.code, exc.message)
    name = type(exc).__name__ if exc is not None else ""
    if (
        name == "InvalidCredentialsError"
        or "Credential" in name
        or "Authentication" in name
        or "Auth" in name
        or "Pairing" in name
    ):
        return ("invalid_credentials", "Apple TV authentication failed")
    if isinstance(exc, (TimeoutError, asyncio.TimeoutError)):
        return ("timeout", "Apple TV request timed out")
    if isinstance(exc, (ConnectionError, OSError)):
        return ("connection_failed", "Apple TV connection failed")
    if name == "NotSupportedError":
        return ("not_supported", "Apple TV feature not supported")
    return ("bridge_error", "Apple TV bridge error")


def emit_error(exc):
    code, message = classify_error(exc)
    emit({"ok": False, "code": code, "error": message})


def read_app(atv):
    try:
        return atv.metadata.app
    except Exception as exc:
        if type(exc).__name__ == "NotSupportedError":
            return None
        expected = None
        try:
            import pyatv.exceptions as exceptions
            expected = getattr(exceptions, "NotSupportedError", None)
        except Exception:
            expected = None
        if isinstance(expected, type) and isinstance(exc, expected):
            return None
        raise


def _drain_task_result(task):
    if task.cancelled():
        return
    try:
        task.exception()
    except (asyncio.CancelledError, asyncio.InvalidStateError):
        return


async def bounded_wait(awaitables, timeout):
    global _cleanup_timed_out
    tasks = []
    for item in awaitables or ():
        if item is None:
            continue
        tasks.append(asyncio.ensure_future(item) if asyncio.iscoroutine(item) else item)
    if not tasks:
        return False
    budget = max(0.0, float(timeout))
    end = time.monotonic() + budget
    done, pending = await asyncio.wait(tasks, timeout=budget)
    for task in done:
        _drain_task_result(task)
    if not pending:
        return False
    for task in pending:
        task.cancel()
    remaining = max(0.0, end - time.monotonic())
    done, still = await asyncio.wait(pending, timeout=min(remaining, 0.05))
    for task in done:
        _drain_task_result(task)
    if still:
        _cleanup_timed_out = True
        return True
    return False


def decode_fourcc(code):
    if isinstance(code, bool) or not isinstance(code, int) or not 1 <= code <= 0xFFFFFFFF:
        return ""
    raw = code.to_bytes(4, "big")
    if any(byte < 0x20 or byte > 0x7E for byte in raw):
        return ""
    return raw.decode("ascii")


def codec_from_fourcc(code):
    fourcc = decode_fourcc(code)
    if fourcc in ("alac", "qlac"):
        return "ALAC"
    if fourcc in ("aac ", "qaac", "aach", "aacp"):
        return "AAC"
    if fourcc in ("ec-3", "ec+3", "qec3"):
        return "EC-3"
    return ""


def positive_int(value):
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        return None
    return int(value)


def has_optional_field(parent, field):
    if parent is None:
        return False
    has_field = getattr(parent, "HasField", None)
    if callable(has_field):
        try:
            return bool(has_field(field))
        except (ValueError, AttributeError):
            return getattr(parent, field, None) is not None
    return getattr(parent, field, None) is not None


def submessage(parent, field):
    if not has_optional_field(parent, field):
        return None
    return getattr(parent, field, None)


def mrp_matches_playing(mrp_playing, raw, playing):
    if playing is None:
        return True
    matched = False
    mrp_item_id = clean_str(getattr(mrp_playing, "item_identifier", ""))
    playing_hash = clean_str(getattr(playing, "hash", ""))
    if mrp_item_id and playing_hash:
        if mrp_item_id != playing_hash:
            return False
        matched = True
    raw_store_id = positive_int(getattr(raw, "iTunesStoreIdentifier", 0))
    playing_store_id = positive_int(getattr(playing, "itunes_store_identifier", 0))
    if raw_store_id is not None and playing_store_id is not None:
        if raw_store_id != playing_store_id:
            return False
        matched = True
    raw_content_id = clean_str(getattr(raw, "contentIdentifier", ""))
    playing_content_id = clean_str(getattr(playing, "content_identifier", ""))
    if raw_content_id and playing_content_id:
        if raw_content_id != playing_content_id:
            return False
        matched = True
    for raw_field, playing_field in (
        ("title", "title"),
        ("trackArtistName", "artist"),
        ("albumName", "album"),
    ):
        if has_optional_field(raw, raw_field):
            raw_val = clean_str(getattr(raw, raw_field, ""))
            if raw_val:
                if raw_val != clean_str(getattr(playing, playing_field, "")):
                    return False
                matched = True
    return matched


def read_audio_state(atv, playing=None):
    try:
        from pyatv.const import Protocol
        mrp = atv.metadata.get(Protocol.MRP)
        mrp_playing = getattr(getattr(mrp, "psm", None), "playing", None)
        raw = getattr(mrp_playing, "metadata", None)
        if raw is None or not mrp_matches_playing(mrp_playing, raw, playing):
            return (None, False)
        active = submessage(raw, "activeFormat")
        if active is None:
            return (None, True)
        active_fourcc = decode_fourcc(getattr(active, "codec", 0))
        codec = codec_from_fourcc(getattr(active, "codec", 0))
        if not codec:
            return (None, True)
        raw_bit_depth = getattr(active, "bitDepth", None)
        bit_depth = positive_int(raw_bit_depth)
        can_borrow_depth = (
            raw_bit_depth is None
            or (isinstance(raw_bit_depth, int) and not isinstance(raw_bit_depth, bool) and raw_bit_depth == 0)
        )
        sample_rate = positive_int(getattr(active, "sampleRate", 0))
        bitrate = positive_int(getattr(active, "bitrate", 0))
        if active_fourcc == "qlac" and can_borrow_depth and sample_rate is not None:
            preferred = submessage(raw, "preferredFormat")
            if preferred is not None and decode_fourcc(getattr(preferred, "codec", 0)) == "alac":
                pref_bits = positive_int(getattr(preferred, "bitDepth", 0))
                pref_rate = positive_int(getattr(preferred, "sampleRate", 0))
                if pref_bits is not None and pref_rate is not None and pref_rate == sample_rate:
                    bit_depth = pref_bits
        audio = {"codec": codec}
        if bit_depth is not None:
            audio["bitDepth"] = bit_depth
        if sample_rate is not None:
            audio["sampleRate"] = sample_rate
        if bitrate is not None:
            audio["bitrate"] = bitrate
        return (audio, True)
    except Exception:
        return (None, False)


def read_audio_format(atv, playing=None):
    return read_audio_state(atv, playing)[0]


def _player_path_ids(path):
    if path is None:
        return ("", "")
    client = submessage(path, "client")
    player = submessage(path, "player")
    return (
        clean_str(getattr(client, "bundleIdentifier", "")) if client is not None else "",
        clean_str(getattr(player, "identifier", "")) if player is not None else "",
    )


async def refresh_mrp_queue(atv, timeout):
    """Refresh the active MRP player's queue so cleared queues do not stay stale in pyatv."""
    try:
        from pyatv.const import Protocol
        from pyatv.protocols.mrp import messages, protobuf as pb
    except Exception:
        return False
    try:
        mrp = atv.metadata.get(Protocol.MRP)
    except Exception:
        return False
    psm = getattr(mrp, "psm", None)
    protocol = getattr(psm, "protocol", None)
    send_and_receive = getattr(protocol, "send_and_receive", None)
    active_client = getattr(psm, "client", None)
    active_player = getattr(psm, "playing", None)
    if not callable(send_and_receive) or active_client is None or active_player is None:
        return False
    if not getattr(active_player, "items", None):
        return False

    msg = messages.create(pb.PLAYBACK_QUEUE_REQUEST_MESSAGE)
    req = pb.extract_inner(msg)
    req.location = 0
    req.length = 1
    req.includeMetadata = True

    budget = float(timeout)
    try:
        resp = await asyncio.wait_for(send_and_receive(msg, timeout=budget), budget)
    except asyncio.CancelledError:
        raise
    except (TimeoutError, asyncio.TimeoutError, ConnectionError, OSError):
        raise
    except Exception as exc:
        if type(exc).__name__ == "InvalidStateError":
            raise
        return False

    if resp is None or getattr(resp, "errorCode", 0):
        return False
    if not has_optional_field(resp, "type") or getattr(resp, "type", None) != pb.SET_STATE_MESSAGE:
        return False
    setstate = pb.extract_inner(resp)
    if setstate is None or not has_optional_field(setstate, "playbackQueue"):
        return False
    queue = submessage(setstate, "playbackQueue")
    if queue is None:
        return False

    # Re-read after awaiting so an app or player switch mid-RPC is never clobbered.
    current_client = getattr(psm, "client", None)
    current_player = getattr(psm, "playing", None)
    if current_client is None or current_player is None:
        return False

    resp_bundle, resp_player_id = _player_path_ids(submessage(queue, "resolvedPlayerPath"))
    state_bundle, state_player_id = _player_path_ids(submessage(setstate, "playerPath"))
    if not resp_bundle:
        resp_bundle, resp_player_id = state_bundle, state_player_id
    elif not resp_player_id and (not state_bundle or state_bundle == resp_bundle):
        resp_player_id = state_player_id
    cur_bundle = clean_str(getattr(current_client, "bundle_identifier", ""))
    cur_player_id = clean_str(getattr(current_player, "identifier", ""))
    if not resp_bundle or resp_bundle != cur_bundle:
        return False
    if resp_player_id and cur_player_id and resp_player_id != cur_player_id:
        return False

    new_items = list(getattr(queue, "contentItems", ()) or ())
    new_location = getattr(queue, "location", 0)
    if not isinstance(new_location, int) or isinstance(new_location, bool) or new_location < 0:
        new_location = 0
    if new_items and new_location >= len(new_items):
        return False
    current_player.items = new_items
    current_player.location = new_location if new_items else 0
    return True


def build_snapshot(app, playing, audio=None, audio_checked=False):
    app_id = clean_str(getattr(app, "identifier", "")) if app else ""
    app_name = clean_str(getattr(app, "name", "")) if app else ""
    snapshot = {
        "ok": True,
        "appId": app_id or None,
        "appName": app_name or None,
        "state": state_name(getattr(playing, "device_state", None)) if playing else "idle",
        "track": clean_str(getattr(playing, "title", "")) if playing else "",
        "artist": clean_str(getattr(playing, "artist", "")) if playing else "",
        "album": clean_str(getattr(playing, "album", "")) if playing else "",
    }
    if isinstance(audio, dict) and audio:
        snapshot["audio"] = audio
    elif audio_checked:
        snapshot["audioChecked"] = True
    return snapshot


async def scan_host(host, timeout):
    import pyatv

    devices = await pyatv.scan(asyncio.get_running_loop(), hosts=[host], timeout=timeout)
    if not devices:
        raise BridgeError("not_found", "Apple TV not found")
    return devices[0]


def apply_credentials(config):
    from pyatv.const import Protocol

    airplay = os.environ.get("APPLE_TV_AIRPLAY_CREDENTIALS", "").strip()
    companion = os.environ.get("APPLE_TV_COMPANION_CREDENTIALS", "").strip()
    if airplay:
        config.set_credentials(Protocol.AirPlay, airplay)
    if companion:
        config.set_credentials(Protocol.Companion, companion)


async def pair_protocol(config, protocol, protocol_key):
    import pyatv

    if config.get_service(protocol) is None:
        return ""
    loop = asyncio.get_running_loop()
    pairing = await pyatv.pair(config, protocol, loop)
    try:
        await pairing.begin()
        if pairing.device_provides_pin:
            emit({"event": "pin_prompt", "protocol": protocol_key})
            pin = (await asyncio.to_thread(sys.stdin.readline)).strip()
            if not pin:
                raise BridgeError("pairing_failed", "Apple TV pairing failed")
            pairing.pin(pin)
        await pairing.finish()
        if not pairing.has_paired:
            raise BridgeError("pairing_failed", "Apple TV pairing failed")
        return pairing.service.credentials or ""
    finally:
        await pairing.close()


async def cmd_pair(host, timeout):
    from pyatv.const import Protocol

    config = await scan_host(host, timeout)

    airplay = await pair_protocol(config, Protocol.AirPlay, "airplay")
    companion = await pair_protocol(config, Protocol.Companion, "companion")
    if not airplay and not companion:
        raise BridgeError("pairing_failed", "Apple TV pairing failed")

    emit({
        "ok": True,
        "host": str(config.address),
        "name": config.name,
        "airplay": airplay,
        "companion": companion,
    })


async def cmd_read(host, timeout):
    import pyatv

    config = await scan_host(host, timeout)
    apply_credentials(config)
    atv = await pyatv.connect(config, asyncio.get_running_loop())
    try:
        playing = await asyncio.wait_for(atv.metadata.playing(), timeout)
        audio, audio_checked = read_audio_state(atv, playing)
        emit(build_snapshot(read_app(atv), playing, audio, audio_checked))
    finally:
        await bounded_wait(atv.close(), min(float(timeout), 2.0))


async def watch_device(host, timeout, stop_event, close_tasks=None):
    import pyatv

    loop = asyncio.get_running_loop()
    config = await scan_host(host, timeout)
    apply_credentials(config)
    atv = await asyncio.wait_for(pyatv.connect(config, loop), timeout)
    last_json = None

    def publish(app, playing, audio=None, audio_checked=False):
        nonlocal last_json
        snap = build_snapshot(app, playing, audio, audio_checked)
        encoded = json.dumps(snap, sort_keys=True, ensure_ascii=False)
        if encoded != last_json:
            last_json = encoded
            emit(snap)

    class PushListener(pyatv.interface.PushListener):
        def playstatus_update(self, updater, playstatus):
            audio, audio_checked = read_audio_state(atv, playstatus)
            publish(read_app(atv), playstatus, audio, audio_checked)

        def playstatus_error(self, updater, exception):
            emit_error(exception)
            stop_event.set()

    class DeviceListener(pyatv.interface.DeviceListener):
        def connection_lost(self, exception):
            emit_error(exception if exception is not None else BridgeError("disconnected", "Apple TV disconnected"))
            stop_event.set()

        def connection_closed(self):
            emit_error(BridgeError("closed", "Apple TV connection closed"))
            stop_event.set()

    # pyatv holds weak references to listeners.
    device_listener = DeviceListener()
    push_listener = PushListener()
    try:
        atv.listener = device_listener
        atv.push_updater.listener = push_listener
        playing = await asyncio.wait_for(atv.metadata.playing(), timeout)
        audio, audio_checked = read_audio_state(atv, playing)
        publish(read_app(atv), playing, audio, audio_checked)
        atv.push_updater.start()
        while True:
            await asyncio.sleep(4.0)
            await refresh_mrp_queue(atv, timeout)
            playing = await asyncio.wait_for(atv.metadata.playing(), timeout)
            audio, audio_checked = read_audio_state(atv, playing)
            publish(read_app(atv), playing, audio, audio_checked)
    finally:
        try:
            atv.push_updater.stop()
        except Exception:
            pass
        closers = atv.close()
        if close_tasks is not None:
            for item in closers or ():
                if item is None:
                    continue
                close_tasks.append(asyncio.ensure_future(item) if asyncio.iscoroutine(item) else item)
        else:
            await bounded_wait(closers, min(float(timeout), 2.0))


async def cmd_watch(host, timeout):
    loop = asyncio.get_running_loop()
    stop_event = asyncio.Event()

    def stdin_ready():
        if not os.read(sys.stdin.fileno(), 4096):
            stop_event.set()

    # The parent owns the write end of this pipe. EOF must also cancel discovery
    # or a pending metadata request, without leaving a blocking executor thread.
    fd = sys.stdin.fileno()
    reader_installed = False
    try:
        loop.add_reader(fd, stdin_ready)
        reader_installed = True
    except (NotImplementedError, PermissionError):
        # Windows event loops and regular files cannot register a pipe reader.
        def wait_for_eof():
            try:
                while os.read(fd, 4096):
                    pass
            except OSError:
                pass
            try:
                loop.call_soon_threadsafe(stop_event.set)
            except RuntimeError:
                pass  # The event loop already closed.

        threading.Thread(target=wait_for_eof, daemon=True).start()
    signals = []
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop_event.set)
            signals.append(sig)
        except NotImplementedError:
            pass
    close_tasks = []
    device = asyncio.create_task(watch_device(host, timeout, stop_event, close_tasks))
    stopped = asyncio.create_task(stop_event.wait())
    try:
        await asyncio.wait((device, stopped), return_when=asyncio.FIRST_COMPLETED)
        if device.done():
            await device
    finally:
        if reader_installed:
            loop.remove_reader(fd)
        for task in (device, stopped):
            if not task.done():
                task.cancel()
        deadline = time.monotonic() + min(float(timeout), 2.0)
        await bounded_wait((device, stopped), max(0.0, deadline - time.monotonic()))
        await bounded_wait(close_tasks, max(0.0, deadline - time.monotonic()))
        for sig in signals:
            loop.remove_signal_handler(sig)


def _other_tasks_pending():
    current = asyncio.current_task()
    return any(
        not task.done()
        for task in asyncio.all_tasks(asyncio.get_running_loop())
        if task is not current
    )


async def main(force_exit=False):
    exit_code = 0
    try:
        if len(sys.argv) < 3 or sys.argv[1] not in ("pair", "read", "watch"):
            raise BridgeError("usage", "Apple TV bridge usage error")
        mode = sys.argv[1]
        host = sys.argv[2].strip()
        timeout = float(sys.argv[3]) if len(sys.argv) > 3 else 5.0
        if mode == "pair":
            await cmd_pair(host, timeout)
        elif mode == "read":
            await cmd_read(host, timeout)
        else:
            await cmd_watch(host, timeout)
    except Exception as exc:
        exit_code = 1
        if force_exit and (_cleanup_timed_out or _other_tasks_pending()):
            emit_error(exc)
        else:
            raise
    except BaseException:
        exit_code = 1
        if not (force_exit and (_cleanup_timed_out or _other_tasks_pending())):
            raise
    finally:
        if force_exit and (_cleanup_timed_out or _other_tasks_pending()):
            sys.stdout.flush()
            sys.stderr.flush()
            os._exit(exit_code)


if __name__ == "__main__":
    _cleanup_timed_out = False
    try:
        asyncio.run(main(True))
    except Exception as exc:
        emit_error(exc)
        sys.exit(1)
