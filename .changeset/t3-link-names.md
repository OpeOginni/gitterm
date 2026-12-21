---
"@gitterm/cli": patch
---

`gitterm t3 link` names the workspace `<project> · GitTerm` in T3 Code and the dashboard (or `--name`), and says which machine to pick. It stops before creating anything outside a Git repository, in one with no commits, without T3 Code installed, or with bad flags. Running it again reuses the workspace this T3 Code already links; `--new` creates another. `--no-repo` creates a workspace with no checkout. `gitterm t3 unlink` without an id asks which workspace to delete. `--json` adds `environmentName`.
