---
"@gitterm/cli": minor
"@gitterm/sdk": minor
"@gitterm/opencode": minor
---

`gitterm sandbox auto on` sends your agents' tests, linters and type checks to a sandbox when this computer is busy, its disk is nearly full, or a sandbox was clearly faster. Otherwise they run here as usual. It works in Claude Code, OpenCode and Pi, is off by default, never asks in the middle of a turn, and runs the command here when a sandbox can't be used.

The `gitterm-sandbox` skill and Pi's extension now only explain how to use another machine. When to use one is up to you.
