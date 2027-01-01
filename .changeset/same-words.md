---
"@gitterm/cli": minor
"@gitterm/sdk": minor
"@gitterm/opencode": patch
---

The same words for every provider and command. `--machine small`, `medium`, `large` and the other standard names now work on your own provider accounts, and `gitterm sandbox machines` lists them. Sandboxes and workspaces share `pause`, `resume` and `delete`, and pick from a list when no id is given. They replace `workspace stop`, `restart` and `terminate`, which are gone, and `sandbox destroy`. `gitterm sandbox setup` asks every provider's questions the same way. Up to five sandboxes can run at once per account, and paused ones don't count.
