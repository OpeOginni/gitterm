---
"@gitterm/agent-runtime": minor
"@gitterm/sdk": minor
"@gitterm/opencode": minor
"@gitterm/cli": minor
---

Agents name workspaces and sandboxes after a short activity, such as "Fix login redirect". In a cloud workspace, the agent runs `gitterm workspace rename "<activity>"`, and a name you set yourself, at creation or later, is kept. New sandboxes are named after their purpose unless given a name (which is then kept), with the repo in a `gitterm_repo` label that the dashboard and `gitterm sandbox list` show. The new `sandbox_rename` tool (OpenCode, Pi) and `gitterm sandbox rename` rename a GitTerm sandbox when it is reused. The SDK adds `workspaces.rename`, `sandboxes.rename`, the sandbox client's `rename` and `canRename`, the workspace client's `self.setTitle`, and `checkoutName`. Renames made elsewhere now reach local sandbox records and the OpenCode sidebar.

The dashboard shows how many sessions each OpenCode, T3 Code and Pi workspace has, as the workspace reports them.
