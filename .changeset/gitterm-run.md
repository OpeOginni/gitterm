---
"@gitterm/cli": minor
"@gitterm/sdk": minor
"@gitterm/opencode": patch
---

`gitterm run -- <command>` runs a build or test suite on another machine as if it ran here: it sends the checkout, installs dependencies when they changed, streams the output and returns the exit code. `gitterm setup` asks once whether agents may do this without asking. An "Always" can now cover every project on this computer and applies to a repository's Git worktrees, and on a GitTerm account it stops at $5 a month (`gitterm sandbox limit`). Update a self-hosted GitTerm server first, since the limit needs it.
