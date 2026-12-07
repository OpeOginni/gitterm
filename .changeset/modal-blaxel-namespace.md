---
"@gitterm/sdk": minor
"@gitterm/agent-runtime": minor
"@gitterm/cli": minor
---

Add Modal, Blaxel and Namespace sandbox providers. All three work with your own key in sandbox accounts, `gitterm sandbox setup` and direct workspaces. Blaxel also runs managed workspaces and sandboxes on a GitTerm server. Modal and Namespace cannot pause, so on a GitTerm server they run sandboxes only, not agent workspaces, and an idle sandbox is deleted instead of paused.
