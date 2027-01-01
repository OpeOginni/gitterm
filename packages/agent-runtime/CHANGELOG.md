# @gitterm/agent-runtime

## 0.12.0

### Minor Changes

- 5af82f5: AWS runs each sandbox and workspace on its own EC2 instance instead of ECS. It keeps its files across a pause, hibernates with its memory where the instance type allows, and GitTerm serves its previews. An AWS provider's region is now one of its settings, so the SDK's `region` and custom `image` options are gone for AWS. Delete AWS workspaces before you upgrade a self-hosted server: the upgrade stops while any are left.

### Patch Changes

- 9f60852: The `gitterm` command and the OpenCode plugin start faster: a provider's code loads only when it is used.

## 0.11.2

### Patch Changes

- Use the OpenCode 2.7 client for workspace connections.

## 0.11.1

### Patch Changes

- 235aab5: Start sandboxes and workspaces significantly faster across managed Gitterm Compute and user-owned / BYOK providers:

  - Parallelize workspace provisioning (agent install, git clone, batched file writes, preview registration, and DB recording) with 0.1s readiness polling and fast-fail cleanup.
  - Use partial git clones (`--filter=blob:none`) for renewable/public repos, skip redundant `git fetch` round trips, and eliminate the Node cold-start during GitHub auth setup.
  - Cache sandbox handles and provider transports (E2B, Daytona, Boat, Vercel, boxd, Blaxel, and direct SDK accounts), add native batch `writeFiles`, and pre-expose Vercel agent ports at creation.
  - Reduce API pre-flight latency with short-TTL provider config & commit-identity caching, single-token GitHub validation, default-on project snapshots (including T3Code and Pi), and parallel cold installs.
  - Parallelize sandbox source capture and chunked uploads, collapse source upload from 5 provider calls to 2, and reuse `ensureRunning()` runtime details during cloud moves.

- 510a4a8: Ask OpenCode to continue on your phone. After the agent finishes its reply, approve the move and scan the QR code in the OpenCode app. The cloud session waits for your next message. Type `/cloud-return` in the original session to bring it back.

## 0.11.0

### Minor Changes

- 1ac8596: Provider sizes match what the providers give:

  - **Daytona:** sandboxes and workspaces get a 10 GiB disk unless you set `disk`. Daytona's own default is 3 GiB.
  - **Vercel:** a sandbox can live up to 24 hours, as your Vercel plan allows, instead of 5.
  - **Modal:** `cpu` is described as physical cores, where 1 core is 2 vCPU, and the docs say that a size you set is billed even while idle.
  - **ComputeSDK:** a disk size reaches ComputeSDK.
  - **InstaBox:** a Mac is described as 24 GiB of memory and a 256 GiB disk.

## 0.10.0

### Minor Changes

- 07157dd: Add OAuth token support (`accessToken`, `onAuthExpired`, `onAuthRevoked`, Boat `org`) and `"billing"` / `"scope"` error classification to the Boat and InstaBox sandbox transports, plus `ComputeAccountError` and one-shot `useGittermCredits` on workspace and sandbox creation in the SDK.

## 0.9.0

### Minor Changes

- b78cd69: Agents name workspaces and sandboxes after a short activity, such as "Fix login redirect". In a cloud workspace, the agent runs `gitterm workspace rename "<activity>"`, and a name you set yourself, at creation or later, is kept. New sandboxes are named after their purpose unless given a name (which is then kept), with the repo in a `gitterm_repo` label that the dashboard and `gitterm sandbox list` show. The new `sandbox_rename` tool (OpenCode, Pi) and `gitterm sandbox rename` rename a GitTerm sandbox when it is reused. The SDK adds `workspaces.rename`, `sandboxes.rename`, the sandbox client's `rename` and `canRename`, the workspace client's `self.setTitle`, and `checkoutName`. Renames made elsewhere now reach local sandbox records and the OpenCode sidebar.

  The dashboard shows how many sessions each OpenCode, T3 Code and Pi workspace has, as the workspace reports them.

## 0.8.1

### Patch Changes

- 7b3509e: Built and tested against OpenCode 2.6.1, including its cookie-free browser pairing. Pi workspaces on your own providers now install Pi 1.10.0.

## 0.8.0

### Minor Changes

- 9def99c: Add ComputeSDK as a sandbox provider. Sandbox accounts take `provider: "computesdk"` with your ComputeSDK API key and an optional `providerOrder`, and `gitterm sandbox setup` offers it. ComputeSDK's Sandbox Router can't pause, so it runs sandboxes only, not cloud workspaces.
- 4cb23d0: Add InstaBox as a provider for sandboxes and cloud workspaces. Sandbox accounts take `provider: "instabox"` with your InstaBox API key, and `gitterm sandbox setup` offers it; direct workspaces use `{ type: "instabox" }`. Linux sandboxes are Firecracker microVMs that keep memory and processes when paused, with optional `vcpus`, `memMiB`, `gpu`, `template` and `snapshot`. `macOS: true` starts a dedicated Apple Silicon Mac and needs `acceptMinimumLease: true`, because InstaBox bills each Mac for at least 24 hours.
- 51cb45f: Add the standardized sandbox lifecycle & crash contract: optional `SandboxProviderInfo.stopped`, shared `SANDBOX_WEBHOOKS` adapter registry (`e2b`, `daytona`, `boat`, `instabox`), and `readAgentExit()`.

## 0.7.1

### Patch Changes

- 5727cb4: Sandbox accounts that go through Gitterm are now described as your Gitterm account instead of a plan, since gitterm.dev bills prepaid credits. `gitterm sandbox setup` lists Modal as "Modal" and asks for the token secret by name. Vercel sandbox accounts accept the `node26` runtime, and Daytona's `target` is optional in the SDK's direct mode.

## 0.7.0

### Minor Changes

- Discover and select machines for workspaces and sandboxes. Supported providers now offer Windows, reserved macOS, GPU, ARM64 and larger Linux machines.

## 0.6.0

### Minor Changes

- 4dfe5ba: Add Modal, Blaxel, Namespace and boxd sandbox providers. All four work with your own key in sandbox accounts, `gitterm sandbox setup` and direct workspaces. Blaxel and boxd also run managed workspaces and sandboxes on a GitTerm server. Modal and Namespace cannot pause, so on a GitTerm server they run sandboxes only, not agent workspaces, and an idle sandbox is deleted instead of paused.

  Use ComputeSDK's direct adapters for selected Daytona and Boat operations. Boat now transfers binary files with signed URLs and supports artifacts larger than 5 MiB.

## 0.5.0

### Minor Changes

- 80903ae: Support the `gcp` provider for workspaces and managed sandboxes on self-hosted GitTerm servers. The sandbox command server takes a separate preview token, proxies WebSocket previews, answers malformed requests with 400 and closes a preview's upstream connection when the client leaves.

  A sandbox job that finishes while its state is being read is no longer reported as lost.

## 0.4.0

### Minor Changes

- 079040b: Add optional `SandboxTransport.resumeFromDisk()` support, accept fresh environment values on resume, and report when a sandbox starts from disk. `SandboxTransport.resume()` can now return `{ fromDisk: boolean }` instead of `void`.

### Patch Changes

- Batch file writes during managed workspace setup to reduce sandbox requests.

## 0.3.2

### Patch Changes

- 2172671: Identify OpenCode HTTP failures as `RuntimeHttpError` in logs and stack traces.
