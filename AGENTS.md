# Contributor notes

The service polls home A/V devices and renders 64×32 frames for Tidbyt and Tronbyt displays. See [SETUP.md](docs/SETUP.md) for device pairing and configuration.

- Run `npm ci` and `npm test` with Node.js 22.9 or newer and Python 3.
- Implement source adapters in `src/sources/adapters.mjs`, field selection in `src/display/resolver.mjs`, and layout in `src/display/frame.mjs`. Check long titles, missing metadata, and standby cleanup when changing display behavior.
- Keep device credentials in the ignored `.env` file. Use environment variable names for secret references in `displays.json`.
- Verify the LG TV’s SHA-256 certificate pin before opening a WebSocket or sending any SSAP message, including a stored client key.

## Multi-Agent Workflow (Gemini 4 Neon Orchestrator → GPT-6.3 Astra Worker & Reviewer)

Use this workflow for non-trivial changes in this repository:

- **Orchestrator:** **Gemini 4 Neon via Antigravity** (`antigravity` / `gemini-4-neon`, top-level thread) — scope the task, inspect code/state, write clear briefs, coordinate worker & review passes, fix small/surgical findings directly, run final verification (`npm test`), commit, and report to the user.
- **Implementation Worker:** **GPT-6.3 Astra via Codex** (`delegate_task` with `role: "implementation"`, `target: { providerInstanceId: "codex", model: "gpt-6.3-astra" }`) — implement substantive features, refactors, bug fixes, tests, and multi-item review remediation.
- **Reviewer:** **GPT-6.3 Astra via Codex** (`delegate_task` with `role: "review"`, `target: { providerInstanceId: "codex", model: "gpt-6.3-astra", options: { reasoningEffort: "high" } }`) — run an independent review in a fresh delegate before finishing, and launch a new `delegate_task` for any re-check.
- Call `orchestrator_capabilities` once per thread before the first `delegate_task`. Delegated children do their own work without spawning nested delegates.
