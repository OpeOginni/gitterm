---
"@gitterm/cli": minor
"@gitterm/sdk": minor
"@gitterm/agent-runtime": minor
---

Add InstaBox as a provider for sandboxes and cloud workspaces. Sandbox accounts take `provider: "instabox"` with your InstaBox API key, and `gitterm sandbox setup` offers it; direct workspaces use `{ type: "instabox" }`. Linux sandboxes are Firecracker microVMs that keep memory and processes when paused, with optional `vcpus`, `memMiB`, `gpu`, `template` and `snapshot`. `macOS: true` starts a dedicated Apple Silicon Mac and needs `acceptMinimumLease: true`, because InstaBox bills each Mac for at least 24 hours.
