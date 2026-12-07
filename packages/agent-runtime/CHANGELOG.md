# @gitterm/agent-runtime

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
