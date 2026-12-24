---
"@gitterm/sdk": minor
"@gitterm/cli": minor
"@gitterm/opencode": minor
---

With your own provider key, sandboxes get 4 vCPU and 8 GB of memory when your settings don't choose a size (16 GB on boxd). E2B's default was 512 MB and Daytona's 1 GB, too little for most builds. exe.dev, Blaxel and Modal keep their own defaults.

- **Cost:** sandboxes on E2B, Daytona, Vercel, Namespace, boxd and ComputeSDK get bigger, so your provider can charge more per hour. Set a size on the account to change it.
- **Part of a size:** on Daytona, a part of `resources` you leave out now comes from this default too, so `{ "disk": 5 }` gives 4 vCPU and 8 GiB. The same goes for Namespace's `vcpus` when only `memoryMb` is set.
- **Approvals:** an "Always" you gave for an account's default machine covers the bigger default, also in OpenCode. In the CLI, Pi and the skills, `gitterm project reset` makes a project ask again.
- **Snapshots:** on E2B, Daytona, Boat, boxd and InstaBox, a snapshot keeps the size it was saved at. Save a new one to get the bigger size. On Boat, a `size` on the account still wins.
