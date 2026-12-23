---
"@gitterm/sdk": minor
"@gitterm/cli": minor
"@gitterm/opencode": minor
---

With your own provider key, sandboxes get 4 vCPU and 8 GB of memory when your settings don't choose a size (16 GB on boxd). E2B's default was 512 MB and Daytona's 1 GB, too little for most builds. Vercel, Namespace, boxd and ComputeSDK sandboxes get bigger too, so they can cost more per hour: set a size on the account to change it. exe.dev, Blaxel and Modal keep their own defaults.
