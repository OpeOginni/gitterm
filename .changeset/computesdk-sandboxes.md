---
"@gitterm/cli": minor
"@gitterm/sdk": minor
"@gitterm/agent-runtime": minor
---

Add ComputeSDK as a sandbox provider. Sandbox accounts take `provider: "computesdk"` with your ComputeSDK API key and an optional `providerOrder`, and `gitterm sandbox setup` offers it. ComputeSDK's Sandbox Router can't pause, so it runs sandboxes only, not cloud workspaces.
