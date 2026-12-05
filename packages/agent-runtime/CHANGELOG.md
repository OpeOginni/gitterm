# @gitterm/agent-runtime

## 0.4.0

### Minor Changes

- 079040b: Add optional `SandboxTransport.resumeFromDisk()` support, accept fresh environment values on resume, and report when a sandbox starts from disk. `SandboxTransport.resume()` can now return `{ fromDisk: boolean }` instead of `void`.

### Patch Changes

- Batch file writes during managed workspace setup to reduce sandbox requests.

## 0.3.2

### Patch Changes

- 2172671: Identify OpenCode HTTP failures as `RuntimeHttpError` in logs and stack traces.
