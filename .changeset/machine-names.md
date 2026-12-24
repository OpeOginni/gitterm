---
"@gitterm/sdk": minor
"@gitterm/cli": minor
"@gitterm/opencode": minor
---

Machine names mean the same on every provider. `micro`, `small`, `medium`, `large`, `xlarge` and `2xlarge` are 1, 2, 4, 8, 16 and 32 vCPU, with 2 GB of memory for each or more. Windows, ARM, Mac and GPU machines follow the same pattern, such as `windows-large` and `gpu-rtx4090`.

You can also say `linux`, `windows`, `arm`, `mac` or `gpu`. You approve the machine the name stands for, at its size: if `large` becomes bigger, you are asked again.

On a self-hosted server that has run this version's migration, `small` and `large` can mean another size than before. On Daytona, for example, `large` goes from 4 to 8 vCPU. `standard` still means the default machine. gitterm.dev's own machines keep their names.
