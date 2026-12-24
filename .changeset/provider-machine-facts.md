---
"@gitterm/agent-runtime": minor
"@gitterm/sdk": minor
"@gitterm/cli": patch
"@gitterm/opencode": patch
---

Provider sizes match what the providers give:

- **Daytona:** sandboxes and workspaces get a 10 GiB disk unless you set `disk`. Daytona's own default is 3 GiB.
- **Vercel:** a sandbox can live up to 24 hours, as your Vercel plan allows, instead of 5.
- **Modal:** `cpu` is described as physical cores, where 1 core is 2 vCPU, and the docs say that a size you set is billed even while idle.
- **ComputeSDK:** a disk size reaches ComputeSDK.
- **InstaBox:** a Mac is described as 24 GiB of memory and a 256 GiB disk.
