# @gitterm/cli

## 0.17.0

### Minor Changes

- aeb882f: `gitterm sandbox auto on` works in Codex too. Codex ignores new hooks until you trust them, so run `/hooks` in Codex once.
- 0a2655e: A sandbox sync sends only the files that changed and still checks the whole project. Starting a command and reading its output take far fewer round trips.

  Two syncs to one sandbox at the same time no longer get in each other's way on Ubuntu 26.04, where `mkdir` can't be used as a lock.

- e2cbe1e: `gitterm run -- <command>` runs a build or test suite on another machine as if it ran here: it sends the checkout, installs dependencies when they changed, streams the output and returns the exit code. `gitterm setup` asks once whether agents may do this without asking. An "Always" can now cover every project on this computer and applies to a repository's Git worktrees, and on a GitTerm account it stops at $5 a month (`gitterm sandbox limit`). Update a self-hosted GitTerm server first, since the limit needs it.
- caef86c: In OpenCode and Pi, `/cloud` is now `/move` and `/cloud-return` is now `/return`, like `gitterm move` and `gitterm return`. The old names are gone.

  Pi keeps the old commands until you update GitTerm's extension: run `npx @gitterm/cli@latest setup` again, then restart Pi.

- e2cbe1e: The same words for every provider and command. `--machine small`, `medium`, `large` and the other standard names now work on your own provider accounts, and `gitterm sandbox machines` lists them. Sandboxes and workspaces share `pause`, `resume` and `delete`, and pick from a list when no id is given. They replace `workspace stop`, `restart` and `terminate`, which are gone, and `sandbox destroy`. `gitterm sandbox setup` asks every provider's questions the same way. Up to five sandboxes can run at once per account, and paused ones don't count.
- 64f7b39: `gitterm sandbox auto on` sends your agents' tests, linters and type checks to a sandbox when this computer is busy, its disk is nearly full, or a sandbox was clearly faster. Otherwise they run here as usual. It works in Claude Code, OpenCode and Pi, is off by default, never asks in the middle of a turn, and runs the command here when a sandbox can't be used.

  The `gitterm-sandbox` skill and Pi's extension now only explain how to use another machine. When to use one is up to you.

### Patch Changes

- bf2d890: Moving a session with a long conversation is faster: it uploads compressed and in parallel.
- 9f60852: The `gitterm` command and the OpenCode plugin start faster: a provider's code loads only when it is used.
- dfc7c5f: Files synced to a sandbox get a current date instead of 1970, so `cargo` and `make` there notice an edit instead of testing the previous build.

## 0.16.3

### Patch Changes

- Update the OpenCode client to 2.7.0 and install Pi 1.12.0 on direct providers.

## 0.16.2

### Patch Changes

- 7084bd2: `gitterm t3 unlink` now remembers which T3 Code environment to remove even when the workspace URL is unavailable. Run `gitterm t3 unlink <workspaceId>` to clean up a link after the workspace has been deleted.

## 0.16.1

### Patch Changes

- After moving an OpenCode session, the CLI and agent instructions explain how to show the QR code with `/cloud`.

## 0.16.0

### Minor Changes

- 510a4a8: Ask OpenCode to continue on your phone. After the agent finishes its reply, approve the move and scan the QR code in the OpenCode app. The cloud session waits for your next message. Type `/cloud-return` in the original session to bring it back.

### Patch Changes

- 235aab5: Start sandboxes and workspaces significantly faster across managed Gitterm Compute and user-owned / BYOK providers:

  - Parallelize workspace provisioning (agent install, git clone, batched file writes, preview registration, and DB recording) with 0.1s readiness polling and fast-fail cleanup.
  - Use partial git clones (`--filter=blob:none`) for renewable/public repos, skip redundant `git fetch` round trips, and eliminate the Node cold-start during GitHub auth setup.
  - Cache sandbox handles and provider transports (E2B, Daytona, Boat, Vercel, boxd, Blaxel, and direct SDK accounts), add native batch `writeFiles`, and pre-expose Vercel agent ports at creation.
  - Reduce API pre-flight latency with short-TTL provider config & commit-identity caching, single-token GitHub validation, default-on project snapshots (including T3Code and Pi), and parallel cold installs.
  - Parallelize sandbox source capture and chunked uploads, collapse source upload from 5 provider calls to 2, and reuse `ensureRunning()` runtime details during cloud moves.

## 0.15.0

### Minor Changes

- b74fd42: "Always" now approves one sandbox machine in a project, not every machine. After you approve the default machine, a GPU or any other named machine asks again, also when a setup snapshot starts on it. A snapshot whose machine isn't known is approved on its own. Approving an upload no longer approves creating sandboxes. An "Always" you gave before covers default machines only.

  `gitterm sandbox list` and the agents' sandbox lists show the machine a sandbox was created on. In the SDK, `approveProject` takes what to approve, `projectApproves` checks it, and `projectSettings().approvals` lists it. `ACCOUNT_DEFAULT` (`@default`) stands for an account's default machine there and on sandbox records. `approvals` replaces the `approved` boolean, also in `gitterm project --json`.

- 1c2c3a3: Machine names mean the same on every provider. `micro`, `small`, `medium`, `large`, `xlarge` and `2xlarge` are 1, 2, 4, 8, 16 and 32 vCPU, with 2 GB of memory for each or more. Windows, ARM, Mac and GPU machines follow the same pattern, such as `windows-large` and `gpu-rtx4090`.

  You can also say `linux`, `windows`, `arm`, `mac` or `gpu`. You approve the machine the name stands for, at its size: if `large` becomes bigger, you are asked again.

  On a self-hosted server that has run this version's migration, `small` and `large` can mean another size than before. On Daytona, for example, `large` goes from 4 to 8 vCPU. `standard` still means the default machine. gitterm.dev's own machines keep their names.

- 122ebbe: With your own provider key, sandboxes get 4 vCPU and 8 GB of memory when your settings don't choose a size (16 GB on boxd). E2B's default was 512 MB and Daytona's 1 GB, too little for most builds. exe.dev, Blaxel and Modal keep their own defaults.

  - **Cost:** sandboxes on E2B, Daytona, Vercel, Namespace, boxd and ComputeSDK get bigger, so your provider can charge more per hour. Set a size on the account to change it.
  - **Part of a size:** on Daytona, a part of `resources` you leave out now comes from this default too, so `{ "disk": 5 }` gives 4 vCPU and 8 GiB. The same goes for Namespace's `vcpus` when only `memoryMb` is set.
  - **Approvals:** an "Always" you gave for an account's default machine covers the bigger default, also in OpenCode. In the CLI, Pi and the skills, `gitterm project reset` makes a project ask again.
  - **Snapshots:** on E2B, Daytona, Boat, boxd and InstaBox, a snapshot keeps the size it was saved at. Save a new one to get the bigger size. On Boat, a `size` on the account still wins.

### Patch Changes

- 1ac8596: Provider sizes match what the providers give:

  - **Daytona:** sandboxes and workspaces get a 10 GiB disk unless you set `disk`. Daytona's own default is 3 GiB.
  - **Vercel:** a sandbox can live up to 24 hours, as your Vercel plan allows, instead of 5.
  - **Modal:** `cpu` is described as physical cores, where 1 core is 2 vCPU, and the docs say that a size you set is billed even while idle.
  - **ComputeSDK:** a disk size reaches ComputeSDK.
  - **InstaBox:** a Mac is described as 24 GiB of memory and a 256 GiB disk.

## 0.14.0

### Minor Changes

- 72057d0: `gitterm t3 return` lets a T3 Code workspace reach this machine while it runs, through a relay in the workspace, so you can move threads back with T3's own Continue on another machine. The workspace gets the lowest access T3's move needs. `gitterm t3 unlink` offers to move threads back first and always asks before deleting after that.

## 0.13.0

### Minor Changes

- Add an option to leave default connections off when creating a workspace.

## 0.12.1

### Patch Changes

- e70386d: `gitterm t3 link` names the workspace `<project> · GitTerm`, then `<project> · GitTerm · 2` and so on, in T3 Code and the dashboard (or `--name`), and says which machine to pick. It stops before creating anything outside a Git repository, in one with no commits, without T3 Code installed, or with bad flags. `--no-repo` creates a workspace with no checkout. `gitterm t3 unlink` without an id asks which workspace to delete. `--json` adds `environmentName`.

## 0.12.0

### Minor Changes

- 0a136ff: Previews can have a short name, such as "Web app": `sandbox_preview` takes `name` (OpenCode and Pi), `gitterm sandbox preview` takes `--name`, and the SDK's `preview` takes `name`. A preview keeps its name until a new one replaces it; a blank name removes it. The GitTerm Sandboxes panel shows each preview as "Web app :3000", falling back to the first words of the command serving it, or the port alone.
- 2448d22: T3 Code threads now move with T3 Code's own Continue on another machine instead of `gitterm move` and `gitterm return`. `gitterm t3 link` creates a cloud workspace and links it to your T3 Code to move to, and the `gitterm-cloud` skill tells agents in T3 Code to use T3's move. `gitterm setup` no longer changes T3 Code's settings.

## 0.11.0

### Minor Changes

- b78cd69: Agents name workspaces and sandboxes after a short activity, such as "Fix login redirect". In a cloud workspace, the agent runs `gitterm workspace rename "<activity>"`, and a name you set yourself, at creation or later, is kept. New sandboxes are named after their purpose unless given a name (which is then kept), with the repo in a `gitterm_repo` label that the dashboard and `gitterm sandbox list` show. The new `sandbox_rename` tool (OpenCode, Pi) and `gitterm sandbox rename` rename a GitTerm sandbox when it is reused. The SDK adds `workspaces.rename`, `sandboxes.rename`, the sandbox client's `rename` and `canRename`, the workspace client's `self.setTitle`, and `checkoutName`. Renames made elsewhere now reach local sandbox records and the OpenCode sidebar.

  The dashboard shows how many sessions each OpenCode, T3 Code and Pi workspace has, as the workspace reports them.

## 0.10.1

### Patch Changes

- 7b3509e: Built and tested against OpenCode 2.6.1, including its cookie-free browser pairing. Pi workspaces on your own providers now install Pi 1.10.0.

## 0.10.0

### Minor Changes

- 9def99c: Add ComputeSDK as a sandbox provider. Sandbox accounts take `provider: "computesdk"` with your ComputeSDK API key and an optional `providerOrder`, and `gitterm sandbox setup` offers it. ComputeSDK's Sandbox Router can't pause, so it runs sandboxes only, not cloud workspaces.
- 4cb23d0: Add InstaBox as a provider for sandboxes and cloud workspaces. Sandbox accounts take `provider: "instabox"` with your InstaBox API key, and `gitterm sandbox setup` offers it; direct workspaces use `{ type: "instabox" }`. Linux sandboxes are Firecracker microVMs that keep memory and processes when paused, with optional `vcpus`, `memMiB`, `gpu`, `template` and `snapshot`. `macOS: true` starts a dedicated Apple Silicon Mac and needs `acceptMinimumLease: true`, because InstaBox bills each Mac for at least 24 hours.

## 0.9.1

### Patch Changes

- 5727cb4: Sandbox accounts that go through Gitterm are now described as your Gitterm account instead of a plan, since gitterm.dev bills prepaid credits. `gitterm sandbox setup` lists Modal as "Modal" and asks for the token secret by name. Vercel sandbox accounts accept the `node26` runtime, and Daytona's `target` is optional in the SDK's direct mode.

## 0.9.0

### Minor Changes

- Discover and select machines for workspaces and sandboxes. Supported providers now offer Windows, reserved macOS, GPU, ARM64 and larger Linux machines.

## 0.8.0

### Minor Changes

- 4dfe5ba: Add Modal, Blaxel, Namespace and boxd sandbox providers. All four work with your own key in sandbox accounts, `gitterm sandbox setup` and direct workspaces. Blaxel and boxd also run managed workspaces and sandboxes on a GitTerm server. Modal and Namespace cannot pause, so on a GitTerm server they run sandboxes only, not agent workspaces, and an idle sandbox is deleted instead of paused.

  Use ComputeSDK's direct adapters for selected Daytona and Boat operations. Boat now transfers binary files with signed URLs and supports artifacts larger than 5 MiB.

## 0.7.0

### Minor Changes

- Add `gitterm upgrade` to update the global CLI and refresh integrations and skills for every agent found, without sign-in or provider-setup prompts.

### Patch Changes

- Setup now offers to update an older global GitTerm CLI and updates the GitTerm OpenCode plugin when it is already configured.

## 0.6.3

### Patch Changes

- Include the latest sandbox and Google Cloud provider updates. The OpenCode setup also offers to install GitTerm and uses the latest CLI with npx.

## 0.6.2

### Patch Changes

- 66ec0c2: `gitterm setup` no longer copies the gitterm-cloud and gitterm-sandbox skills into Pi's own skills folder, since Pi already reads them from `~/.agents/skills`. Running setup again removes the old copies, so Pi stops warning about skill name collisions on every start.

## 0.6.1

### Patch Changes

- 74b7b48: `gitterm setup` offers to install the `gitterm` command when it isn't on PATH, and the skills and Pi extension run `npx -y @gitterm/cli@latest` when it isn't, so npx no longer reuses an old copy.

## 0.6.0

### Minor Changes

- 079040b: Report when a restarted workspace started from disk, and add `workspaces.restart(ref, { mode: "disk" })` and `gitterm workspace restart --from-disk` for workspaces that can't resume from memory.

## 0.5.2

### Patch Changes

- 2172671: Preserve status colors in workspace lists when status labels have different lengths.
