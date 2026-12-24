# Direct-IP Pairing & Live Providers

## Sub-features
- One-time pairing code generation via CLI (`cgear-server invite --json`) and Web Settings (`POST /api/invites`).
- Direct-IP pairing exchange (`POST /api/pairing/exchange`) returning scoped Bearer token and session metadata.
- Live provider discovery (`GET /api/environment`, `GET /api/providers`) for `pi`, `codex`, and `antigravity`.

## How to get to it (user POV)
- Open `http://<host>:7319` in a browser (or NSH desktop).
- On first launch, the Pairing dialog opens automatically; enter host, port, and one-time invite code.
- Once paired, all enabled providers (`Pi`, `Codex`, `Antigravity`) populate the model picker.

## Driving it with scripts/drive.mjs
- `node .agents/skills/verify/scripts/doctor.mjs --url http://127.0.0.1:<port>` confirms `/api/environment` returns HTTP 200 and provider descriptors.
- `node .agents/skills/verify/scripts/drive.mjs` runs `cgear-server --data-dir <tmp> invite --json` and exchanges the code via `POST /api/pairing/exchange`.

## Gotchas
- `antigravity` requires an authenticated profile dir (`--agy-gemini-dir` or `CGEAR_AGY_GEMINI_DIR`); without it, `agy acp` returns `Authentication required` and falls back to 1 default model entry.
- Static `index.html` must return `Cache-Control: no-cache` so browsers pick up new NSH Web UI bundles after `nsh package`.

## Limited thread takeover
Use the two-arrow button in the chat header to open Handoff. For an incoming limited thread, cancel the header confirmation and verify the restriction remains. Confirm takeover in Handoff, then verify the peer form appears and the thread runtime mode is unchanged. Run `node .agents/skills/verify/scripts/drive.mjs --handoff` against the isolated fixture. The two-server return transfer is covered separately by `cargo test --offline -p cgear-server --test peer_handoff_and_terminals -- --test-threads=1`.
