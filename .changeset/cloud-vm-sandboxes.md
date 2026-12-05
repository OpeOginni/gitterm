---
"@gitterm/sdk": minor
"@gitterm/agent-runtime": minor
---

Support the `gcp` provider for workspaces and managed sandboxes on self-hosted GitTerm servers. The sandbox command server takes a separate preview token, proxies WebSocket previews, answers malformed requests with 400 and closes a preview's upstream connection when the client leaves.

A sandbox job that finishes while its state is being read is no longer reported as lost.
