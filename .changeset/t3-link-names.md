---
"@gitterm/cli": patch
---

`gitterm t3 link` names the workspace `<project> · GitTerm` in T3 Code and the dashboard (or `--name`), and says which machine to pick. It now stops before creating anything outside a Git repository or in one with no commits; `--no-repo` links a workspace only for `delegate_task`. `--json` adds `environmentName`.
