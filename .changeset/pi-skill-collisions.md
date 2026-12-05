---
"@gitterm/cli": patch
---

`gitterm setup` no longer copies the gitterm-cloud and gitterm-sandbox skills into Pi's own skills folder, since Pi already reads them from `~/.agents/skills`. Running setup again removes the old copies, so Pi stops warning about skill name collisions on every start.
