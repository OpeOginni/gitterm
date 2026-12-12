---
"@gitterm/sdk": minor
"@gitterm/agent-runtime": minor
"@gitterm/cli": minor
"@gitterm/opencode": patch
---

Add Modal, Blaxel, Namespace and boxd sandbox providers. All four work with your own key in sandbox accounts, `gitterm sandbox setup` and direct workspaces. Blaxel and boxd also run managed workspaces and sandboxes on a GitTerm server. Modal and Namespace cannot pause, so on a GitTerm server they run sandboxes only, not agent workspaces, and an idle sandbox is deleted instead of paused.

Use ComputeSDK's direct adapters for selected Daytona and Boat operations. Boat now transfers binary files with signed URLs and supports artifacts larger than 5 MiB.
