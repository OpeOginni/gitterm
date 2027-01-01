# Changelog

`@gitterm/sdk` follows semver. Before 1.0, a minor bump (`0.x` → `0.y`) may contain breaking
changes and is listed under **Breaking** below; patch releases never change public types or
behaviour you could have relied on.

## 0.28.0

### Minor Changes

- 5af82f5: AWS runs each sandbox and workspace on its own EC2 instance instead of ECS. It keeps its files across a pause, hibernates with its memory where the instance type allows, and GitTerm serves its previews. An AWS provider's region is now one of its settings, so the SDK's `region` and custom `image` options are gone for AWS. Delete AWS workspaces before you upgrade a self-hosted server: the upgrade stops while any are left.
- 0a2655e: A sandbox sync sends only the files that changed and still checks the whole project. Starting a command and reading its output take far fewer round trips.

  Two syncs to one sandbox at the same time no longer get in each other's way on Ubuntu 26.04, where `mkdir` can't be used as a lock.

- e2cbe1e: `gitterm run -- <command>` runs a build or test suite on another machine as if it ran here: it sends the checkout, installs dependencies when they changed, streams the output and returns the exit code. `gitterm setup` asks once whether agents may do this without asking. An "Always" can now cover every project on this computer and applies to a repository's Git worktrees, and on a GitTerm account it stops at $5 a month (`gitterm sandbox limit`). Update a self-hosted GitTerm server first, since the limit needs it.
- e2cbe1e: The same words for every provider and command. `--machine small`, `medium`, `large` and the other standard names now work on your own provider accounts, and `gitterm sandbox machines` lists them. Sandboxes and workspaces share `pause`, `resume` and `delete`, and pick from a list when no id is given. They replace `workspace stop`, `restart` and `terminate`, which are gone, and `sandbox destroy`. `gitterm sandbox setup` asks every provider's questions the same way. Up to five sandboxes can run at once per account, and paused ones don't count.
- 64f7b39: `gitterm sandbox auto on` sends your agents' tests, linters and type checks to a sandbox when this computer is busy, its disk is nearly full, or a sandbox was clearly faster. Otherwise they run here as usual. It works in Claude Code, OpenCode and Pi, is off by default, never asks in the middle of a turn, and runs the command here when a sandbox can't be used.

  The `gitterm-sandbox` skill and Pi's extension now only explain how to use another machine. When to use one is up to you.

### Patch Changes

- 9f60852: The `gitterm` command and the OpenCode plugin start faster: a provider's code loads only when it is used.
- dfc7c5f: Files synced to a sandbox get a current date instead of 1970, so `cargo` and `make` there notice an edit instead of testing the previous build.

## 0.27.3

### Patch Changes

- Update the OpenCode client to 2.7.0 and install Pi 1.12.0 on direct providers.

## 0.27.2

### Patch Changes

- 9e95f00: When your GitTerm login expires, OpenCode tells you once and stops retrying it. After `gitterm login`, sandboxes work again without restarting OpenCode.

## 0.27.1

### Patch Changes

- 235aab5: Start sandboxes and workspaces significantly faster across managed Gitterm Compute and user-owned / BYOK providers:

  - Parallelize workspace provisioning (agent install, git clone, batched file writes, preview registration, and DB recording) with 0.1s readiness polling and fast-fail cleanup.
  - Use partial git clones (`--filter=blob:none`) for renewable/public repos, skip redundant `git fetch` round trips, and eliminate the Node cold-start during GitHub auth setup.
  - Cache sandbox handles and provider transports (E2B, Daytona, Boat, Vercel, boxd, Blaxel, and direct SDK accounts), add native batch `writeFiles`, and pre-expose Vercel agent ports at creation.
  - Reduce API pre-flight latency with short-TTL provider config & commit-identity caching, single-token GitHub validation, default-on project snapshots (including T3Code and Pi), and parallel cold installs.
  - Parallelize sandbox source capture and chunked uploads, collapse source upload from 5 provider calls to 2, and reuse `ensureRunning()` runtime details during cloud moves.

- 510a4a8: Ask OpenCode to continue on your phone. After the agent finishes its reply, approve the move and scan the QR code in the OpenCode app. The cloud session waits for your next message. Type `/cloud-return` in the original session to bring it back.

## 0.27.0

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

- 1ac8596: Provider sizes match what the providers give:

  - **Daytona:** sandboxes and workspaces get a 10 GiB disk unless you set `disk`. Daytona's own default is 3 GiB.
  - **Vercel:** a sandbox can live up to 24 hours, as your Vercel plan allows, instead of 5.
  - **Modal:** `cpu` is described as physical cores, where 1 core is 2 vCPU, and the docs say that a size you set is billed even while idle.
  - **ComputeSDK:** a disk size reaches ComputeSDK.
  - **InstaBox:** a Mac is described as 24 GiB of memory and a 256 GiB disk.

## 0.26.0

### Minor Changes

- Add an option to leave default connections off when creating a workspace.

## 0.25.0

### Minor Changes

- 07157dd: Add OAuth token support (`accessToken`, `onAuthExpired`, `onAuthRevoked`, Boat `org`) and `"billing"` / `"scope"` error classification to the Boat and InstaBox sandbox transports, plus `ComputeAccountError` and one-shot `useGittermCredits` on workspace and sandbox creation in the SDK.
- 0a136ff: Previews can have a short name, such as "Web app": `sandbox_preview` takes `name` (OpenCode and Pi), `gitterm sandbox preview` takes `--name`, and the SDK's `preview` takes `name`. A preview keeps its name until a new one replaces it; a blank name removes it. The GitTerm Sandboxes panel shows each preview as "Web app :3000", falling back to the first words of the command serving it, or the port alone.

## 0.24.0

### Minor Changes

- b78cd69: Agents name workspaces and sandboxes after a short activity, such as "Fix login redirect". In a cloud workspace, the agent runs `gitterm workspace rename "<activity>"`, and a name you set yourself, at creation or later, is kept. New sandboxes are named after their purpose unless given a name (which is then kept), with the repo in a `gitterm_repo` label that the dashboard and `gitterm sandbox list` show. The new `sandbox_rename` tool (OpenCode, Pi) and `gitterm sandbox rename` rename a GitTerm sandbox when it is reused. The SDK adds `workspaces.rename`, `sandboxes.rename`, the sandbox client's `rename` and `canRename`, the workspace client's `self.setTitle`, and `checkoutName`. Renames made elsewhere now reach local sandbox records and the OpenCode sidebar.

  The dashboard shows how many sessions each OpenCode, T3 Code and Pi workspace has, as the workspace reports them.

## 0.23.1

### Patch Changes

- 7b3509e: Built and tested against OpenCode 2.6.1, including its cookie-free browser pairing. Pi workspaces on your own providers now install Pi 1.10.0.

## 0.23.0

### Minor Changes

- 9def99c: Add ComputeSDK as a sandbox provider. Sandbox accounts take `provider: "computesdk"` with your ComputeSDK API key and an optional `providerOrder`, and `gitterm sandbox setup` offers it. ComputeSDK's Sandbox Router can't pause, so it runs sandboxes only, not cloud workspaces.
- 4cb23d0: Add InstaBox as a provider for sandboxes and cloud workspaces. Sandbox accounts take `provider: "instabox"` with your InstaBox API key, and `gitterm sandbox setup` offers it; direct workspaces use `{ type: "instabox" }`. Linux sandboxes are Firecracker microVMs that keep memory and processes when paused, with optional `vcpus`, `memMiB`, `gpu`, `template` and `snapshot`. `macOS: true` starts a dedicated Apple Silicon Mac and needs `acceptMinimumLease: true`, because InstaBox bills each Mac for at least 24 hours.

## 0.22.1

### Patch Changes

- 5727cb4: Sandbox accounts that go through Gitterm are now described as your Gitterm account instead of a plan, since gitterm.dev bills prepaid credits. `gitterm sandbox setup` lists Modal as "Modal" and asks for the token secret by name. Vercel sandbox accounts accept the `node26` runtime, and Daytona's `target` is optional in the SDK's direct mode.

## 0.22.0

### Minor Changes

- Discover and select machines for workspaces and sandboxes. Supported providers now offer Windows, reserved macOS, GPU, ARM64 and larger Linux machines.

## 0.21.0

### Minor Changes

- 4dfe5ba: Add Modal, Blaxel, Namespace and boxd sandbox providers. All four work with your own key in sandbox accounts, `gitterm sandbox setup` and direct workspaces. Blaxel and boxd also run managed workspaces and sandboxes on a GitTerm server. Modal and Namespace cannot pause, so on a GitTerm server they run sandboxes only, not agent workspaces, and an idle sandbox is deleted instead of paused.

  Use ComputeSDK's direct adapters for selected Daytona and Boat operations. Boat now transfers binary files with signed URLs and supports artifacts larger than 5 MiB.

## 0.20.0

### Minor Changes

- 80903ae: Support the `gcp` provider for workspaces and managed sandboxes on self-hosted GitTerm servers. The sandbox command server takes a separate preview token, proxies WebSocket previews, answers malformed requests with 400 and closes a preview's upstream connection when the client leaves.

  A sandbox job that finishes while its state is being read is no longer reported as lost.

## 0.19.0

### Minor Changes

- 079040b: Report when a restarted workspace started from disk, and add `workspaces.restart(ref, { mode: "disk" })` and `gitterm workspace restart --from-disk` for workspaces that can't resume from memory.

## 0.18.1

### Patch Changes

- 2172671: Normalize GitTerm server URLs with multiple trailing slashes.

## 0.16.0

### Added

- `workspaces.create()` accepts an omitted `repo` to start with an empty project directory. Deploy the updated API before using this option.
- `client.sandboxes.pause()` pauses managed sandboxes.
- `@gitterm/sdk/sandbox` adds `canPause` and `pause()` for accounts whose providers preserve state on pause. Using the sandbox again resumes it.

### Fixed

- Direct E2B sandboxes resume only for their remaining lifetime.
- Pausing a direct Daytona sandbox no longer triggers deletion on stop.

## 0.15.0

### Breaking

- Sandbox account settings infer direct or managed access from `apiKey` or `apiKeyEnv` instead of requiring `mode`.
- Resolve settings with `await resolveSandboxAccount(settings)` before passing the account to `createSandboxBackend` or `describeSandboxAccount`.
- Managed sandbox accounts use the server's default provider instead of defaulting to E2B. Deploy the updated API before using this SDK with managed sandbox accounts.

### Added

- A single sandbox account can be configured inline without `account` and `accounts`.
- `client.sandboxes.providers()` lists the providers available to the account and the server's default.

## 0.12.2

### Changed

- Package metadata only: license, repository and homepage on npm. No code changes.

## 0.12.1

### Changed

- Update the bundled OpenCode client to 2.2.6.

## 0.12.0

### Breaking

- Sandbox capability objects now require `snapshots`, set to `pauses`, `stops`, or `none`.
- Managed Gitterm sizes are limited to `small` and `medium`.

### Added

- `@gitterm/sdk/sandbox` provides sandbox accounts, background jobs, source sync, previews,
  and artifact downloads and apply.
- Setup snapshots can save project dependencies and restore new sandboxes from them.
- Managed sandbox APIs support snapshots and streamed job completion events. Hosted users
  need the API redeployed and pending migrations applied.

### Fixed

- Parallel calls on a paused sandbox no longer fail each other: a call that finds the sandbox
  already resuming waits for it instead of erroring. Needs the API redeployed.
- A background job read right after launch is no longer reported `lost` before its runner starts.

## 0.11.0

### Added

- `SavedBot.updatedAt` and `bots.acquireLease()`'s `updatedAt`: when a bot's saved settings last
  changed, so a running bot can pick up dashboard edits. Hosted users need the API redeployed.

## 0.10.0

### Breaking

- When the API answers with an error, `GittermError.cause` is no longer the internal tRPC client
  error, which printed the raw HTTP response (and, against a development server, its stack trace).
  Use `code`, `status`, and `message`. `NETWORK` errors still carry the underlying fetch failure as
  `cause`.

### Added

- `GittermError.status`: the HTTP status of the API response, `undefined` when the server never
  answered.

### Changed

- `UNAUTHORIZED` errors no longer repeat themselves ("Authentication failed: Authentication
  required"); they keep the server's message and point at the API token. The API now reports a
  rejected token as "Invalid, expired or revoked API token" and invalid input as readable lines
  instead of JSON; hosted users need the API redeployed.

## 0.9.0

### Added

- `workspaces.create({ connections })` accepts integration keys and connection names besides ids.
  `"github"` attaches the GitHub connection that covers the repository's owner (or the
  deployment's shared one); `"google"`, `"mcp"`, and `"executor"` attach the only connection of
  that kind; names match case-insensitively. Ambiguous keys and names are rejected with the
  candidates' ids. Hosted users need the API redeployed.
- `integrations.connections.resolve(references, { repo })` shows what those references would
  attach without creating a workspace (`integrations:read`).

## 0.8.0

### Added

- `runs.create({ attachments })` sends files (base64 + mime, e.g. screenshots) to the agent as
  OpenCode attachments next to the prompt. At most 10 per run and 20 MB of base64 in total; the
  hosted API needs a redeploy before it accepts the field.

## 0.7.0

### Breaking

- Direct workspaces talk to OpenCode through the OpenCode 2 client (`@opencode/client`, bundled
  into `@gitterm/sdk/direct`) instead of `@opencode-ai/sdk/v2`, which is no longer a dependency.
  `DirectAuthIntegration`, `DirectAuthMethod`, and `DirectAuthPrompt` now match OpenCode 2's
  `IntegrationInfo`, `IntegrationMethod`, and `FormField`: auth methods describe their inputs with
  `form` instead of `prompts`, and `command` methods are listed.
- `direct.auth.*` failures reject with `GittermError` (`NOT_FOUND`, `UNAUTHORIZED`, …) instead of a
  plain `Error`.

### Fixed

- Permission replies, question rejections, and OAuth attempt `status()` / `complete()` /
  `cancel()` use the current OpenCode 2 routes and payloads. Hosted runs get the same fix once the
  API is redeployed.

## 0.6.1

### Fixed

- The client keeps the server URL's base path when building the tRPC endpoint, so
  `serverUrl: "https://<host>/api"` (self-hosted behind the path-routing proxy) calls
  `https://<host>/api/trpc` instead of `https://<host>/trpc`. The workspace client and
  `loginWithDeviceCode()` resolve their routes the same way. A base that already ends in `/trpc`
  or `/api` is not doubled, and the hosted default is unchanged.

## 0.6.0

### Breaking

- Removed `client.models.list()` and the `ModelInfo` type. GitTerm no longer keeps a model catalog;
  pass OpenCode `provider/model` IDs directly.
- `client.workspaces.models(workspace)` returns only `providers`; the `models` field is removed.

### Added

- Workspace ports have a `visibility` of `"private"` (default; only the owner's signed-in GitTerm
  browser session) or `"public"` (anyone with the URL, for APIs and webhooks).
  `workspace.ports.open(port, { visibility })` sets it on open, and
  `workspace.ports.setVisibility(port, visibility)` changes it later. `WorkspacePort.visibility` is
  returned from `list()`, `open()`, and `self.get()`.

## 0.5.0

### Breaking

- OpenCode 2 only. `Workspace.opencodeApi`, `DirectWorkspace.opencodeApi`, the `OpencodeApi` type, and
  `opencode.api` on workspace creation inputs are removed; every workspace speaks the OpenCode 2
  `/api/*` API and images/templates must ship `@opencode/cli`.
- Model credentials are provisioned through `~/.gitterm/opencode/credentials.json` plus the
  `gitterm-credentials` OpenCode plugin instead of `auth.json`. When `models` is omitted or
  `inherit: "defaults"`, every saved account of the user travels with the workspace (not only the
  defaults), labelled as in the dashboard; the dashboard default is the active account.
- Direct inline credentials accept an optional `label` shown in OpenCode.
- `direct.auth.setCredential()` accepts API keys only; use `connectOAuth()` for OAuth.
- Attach with `OPENCODE_PASSWORD=<password> opencode --server <url>`; `opencode attach` no longer exists.

## 0.4.0

### Breaking

- Restored OpenCode V1 as the default for managed and direct workspace operations.
- Restored V1 `auth.json` credential provisioning and `opencode attach` connection commands.

## 0.2.2

### Fixed

- Question options are normalised at the runtime boundary: a copied 'Type your own answer' entry becomes `custom: true`, duplicates and blank labels are dropped.
  Hosted users need the API redeployed for this to take effect.

## 0.2.1

### Fixed

- Questions without an explicit `custom` flag now accept free-text answers, matching OpenCode's
  default. Previously such questions could not be answered at all.

## 0.2.0

### Breaking

- Replace `modelCredentials` arrays with `models: { default?, inherit?, providers }`.
  Saved credentials use `{ source: "saved", label }`, defaults use `{ source: "default" }`,
  and inline keys use `{ source: "apiKey", apiKey }`. Keys in `providers` are logical model
  providers (`openai` also selects saved ChatGPT subscriptions). An explicit models block
  inherits nothing unless `inherit: "defaults"` is requested; omitting models retains dashboard defaults.
- `runs.create()` takes `workspace` in both modes. Continue with `context: { type: "continue", run }`.
  Direct runs carry runtime access and all follow-up methods take only the run, not a second workspace.
  Encrypt persisted direct runs; they contain workspace credentials.
- Direct runs now expose the same status/input/result contract and SSE observation as managed runs.
  `cancel()` returns `{ cancelled }`; direct polling wait options are removed.
- Request `createdAt` is null when the runtime does not provide it, rather than a new timestamp
  on every snapshot. Runtime OAuth connection management is explicitly v2-only.
- Run methods take a `RunRef` only: an `AgentRun`, or any `{ workspaceId, id }` object. The
  `(workspaceId, runId)` overloads and the `{ workspaceId, runId }` ref shape are gone.
  Migration: `runs.wait(workspace.id, run.id)` → `runs.wait(run)` or
  `runs.wait({ workspaceId, id: runId })`.
- Question answers are keyed by question `key` instead of positional:
  `{ type: "question", answers: { [question.key]: string[] } }`.
- `AgentQuestionOption` no longer exposes `value`. Replies were always matched by `label`; the
  field only suggested otherwise.
- Timeouts reject with code `TIMEOUT` (previously `NETWORK`): `runs.wait({ timeoutMs })`,
  `workspaces.waitForSetup()`, and `runs.create({ waitForSetup })`.

### Added

- `runs.result(run, { onPermission?, onQuestion?, timeoutMs?, signal? })`: successful terminal
  results with subscriber-local input deduplication and deadlines that include handler time.
  `AgentRunError` retains the run for `INPUT_REQUIRED`, `RUN_FAILED`, and `RUN_CANCELLED`.
- `runs.events()` exposes actionable input-required/resolved and terminal events. Stale responses
  report `INPUT_NOT_PENDING`; responses are not promised to be exactly-once or idempotent.
- `models.list()` for model discovery and `logicalProviderKey` in provider metadata.
- `workspaces.models()` for read-only credential-source and catalog-model discovery.
- Direct workspaces accept `opencode.api: "v1" | "v2"`, defaulting to v1.
- `runs.watch(run, { signal })`: an `AsyncIterable<AgentRun>` of every lifecycle state, ending
  after the terminal one. `runs.wait()` is now a thin helper over it.
- Exported leaf types `AgentPermissionRequest`, `AgentQuestionRequest`, `AgentQuestion`,
  `AgentQuestionOption`, `RunRef`, and `RunWatchOptions`.

### Changed

- Shared v1/v2 runtime adapters and completion rules for managed and direct runs. Intermediate
  assistant tool steps no longer count as completed runs.
- Fixed server validation for all permission/question reply forms, stable request snapshots,
  and atomic removal of answered inputs when responses reach different server replicas.

## 0.1.3

- Workspace automation APIs: `metadata`, `autoTerminateAfterMs`, `image`, `secretFiles`,
  `additionalAgentInstructions`, `opencode.{skills,plugins,config,api}`; `modelCredentials`
  selected by `providerName` + `label` instead of credential id; `WorkspaceLifecycleError`.
