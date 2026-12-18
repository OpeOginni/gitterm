---
"@gitterm/agent-runtime": minor
"@gitterm/sdk": minor
"@gitterm/opencode": minor
"@gitterm/cli": minor
---

Agents name workspaces and sandboxes `<repo>: <activity>`. In a cloud workspace, the agent runs `gitterm workspace rename "<activity>"`, and a name you set yourself is kept. New sandboxes are named `<repo>: <purpose>` unless given a name, and the new `sandbox_rename` tool (OpenCode, Pi) and `gitterm sandbox rename` rename a GitTerm sandbox when it is reused. The SDK adds `workspaces.rename`, `sandboxes.rename`, the sandbox client's `rename` and `canRename`, the workspace client's `self.setTitle`, and `checkoutName`. Renames made elsewhere now reach local sandbox records and the OpenCode sidebar.
