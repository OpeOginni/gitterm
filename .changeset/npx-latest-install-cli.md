---
"@gitterm/cli": patch
---

`gitterm setup` offers to install the `gitterm` command when it isn't on PATH, and the skills and Pi extension run `npx -y @gitterm/cli@latest` when it isn't, so npx no longer reuses an old copy.
