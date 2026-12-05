---
"@gitterm/sdk": patch
"@gitterm/cli": patch
"@gitterm/agent-runtime": patch
---

Report when a restarted workspace started from disk, and add `workspaces.restart(ref, { mode: "disk" })` and `gitterm workspace restart --from-disk` for workspaces that can't resume from memory.
