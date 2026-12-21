# @gitterm/opencode

## 0.5.1

### Patch Changes

- Fix T3 project linking with newer T3 versions.

## 0.5.0

### Minor Changes

- 0a136ff: OpenCode Desktop and the web app get a GitTerm Sandboxes panel: open it from a session's + menu to see this checkout's live sandboxes as cards, with each one's status, where it runs (GitTerm Cloud or your own provider), when it was created and its running jobs, and links to its previews.
- 0a136ff: Previews can have a short name, such as "Web app": `sandbox_preview` takes `name` (OpenCode and Pi), `gitterm sandbox preview` takes `--name`, and the SDK's `preview` takes `name`. A preview keeps its name until a new one replaces it; a blank name removes it. The GitTerm Sandboxes panel shows each preview as "Web app :3000", falling back to the first words of the command serving it, or the port alone.

## 0.4.0

### Minor Changes

- b78cd69: Agents name workspaces and sandboxes after a short activity, such as "Fix login redirect". In a cloud workspace, the agent runs `gitterm workspace rename "<activity>"`, and a name you set yourself, at creation or later, is kept. New sandboxes are named after their purpose unless given a name (which is then kept), with the repo in a `gitterm_repo` label that the dashboard and `gitterm sandbox list` show. The new `sandbox_rename` tool (OpenCode, Pi) and `gitterm sandbox rename` rename a GitTerm sandbox when it is reused. The SDK adds `workspaces.rename`, `sandboxes.rename`, the sandbox client's `rename` and `canRename`, the workspace client's `self.setTitle`, and `checkoutName`. Renames made elsewhere now reach local sandbox records and the OpenCode sidebar.

  The dashboard shows how many sessions each OpenCode, T3 Code and Pi workspace has, as the workspace reports them.

## 0.3.1

### Patch Changes

- 7b3509e: Built and tested against OpenCode 2.6.1, including its cookie-free browser pairing. Pi workspaces on your own providers now install Pi 1.10.0.

## 0.3.0

### Minor Changes

- Sandbox jobs killed for running out of memory now show as out of memory in `sandbox_job` and job notifications, with tips for running them on a larger machine or using less memory.

## 0.2.1

### Patch Changes

- Sandbox accounts on a Gitterm server are now described as your Gitterm account instead of a plan.

## 0.2.0

### Minor Changes

- Discover and select machines for workspaces and sandboxes. Supported providers now offer Windows, reserved macOS, GPU, ARM64 and larger Linux machines.

## 0.1.5

### Patch Changes

- 4dfe5ba: Add Modal, Blaxel, Namespace and boxd sandbox providers. All four work with your own key in sandbox accounts, `gitterm sandbox setup` and direct workspaces. Blaxel and boxd also run managed workspaces and sandboxes on a GitTerm server. Modal and Namespace cannot pause, so on a GitTerm server they run sandboxes only, not agent workspaces, and an idle sandbox is deleted instead of paused.

  Use ComputeSDK's direct adapters for selected Daytona and Boat operations. Boat now transfers binary files with signed URLs and supports artifacts larger than 5 MiB.

## 0.1.4

### Patch Changes

- Include the updated OpenCode adapter that refreshes an already-configured GitTerm plugin during setup.

## 0.1.3

### Patch Changes

- Include the latest sandbox and Google Cloud provider updates. The OpenCode setup also offers to install GitTerm and uses the latest CLI with npx.

## 0.1.2

### Patch Changes

- Update the bundled SDK for workspace recovery.

## 0.1.1

### Patch Changes

- 2172671: Clean up abort listeners between cloud status polls to prevent them from accumulating.
