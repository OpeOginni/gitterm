---
"@gitterm/agent-runtime": patch
"@gitterm/sdk": patch
"@gitterm/cli": patch
"@gitterm/opencode": patch
---

Start E2B sandboxes faster by checking readiness and reading sandbox details in parallel. Moving a session takes fewer remote commands, and OpenCode uploads large checkout snapshots in one request when the server supports it.
