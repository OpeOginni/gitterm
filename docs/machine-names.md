# Machine names and accounts

Status: step 1 of the [build order](#build-order) is built, the rest is design. Provider facts were read from each provider's docs and the SDK
versions we install on Dec 23, 2026. Nothing here was tested against a live provider account.

It covers three things:

1. One set of machine names that means the same on every provider.
2. Every configured account usable by the agent, not only the selected one.
3. `gitterm sandbox run "<command>" --on linux,windows,mac`.

## The common ground

- **Size is the vCPU count, with at least 2 GB of memory per vCPU.** Boat, Vercel, Namespace,
  exe.dev, InstaBox, ComputeSDK and Daytona sell exactly that ratio. boxd and Google Cloud give
  4 GB per vCPU, which still keeps the promise.
- **`medium` (4 vCPU, 8 GB or more) exists on every provider**, and on almost every plan. It
  becomes the default everywhere.
- A machine that gives less than its name promises doesn't get the name.

## Names

| Kind    | Names                                                                                                                                                                                | Meaning                                                    |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| Linux   | `micro`, `small`, `medium`, `large`, `xlarge`, `2xlarge`                                                                                                                             | 1, 2, 4, 8, 16, 32 vCPU                                    |
| ARM     | `arm-` plus a size                                                                                                                                                                   | Same scale                                                 |
| Windows | `windows-` plus a size                                                                                                                                                               | Same scale                                                 |
| Mac     | `mac`, `mac-m4`, `mac-m4pro-24gb`, `mac-m4pro-48gb`                                                                                                                                  | `mac` where the provider doesn't name the chip             |
| GPU     | `gpu-t4`, `-l4`, `-a10`, `-l40s`, `-a100-40gb`, `-a100-80gb`, `-h100`, `-h200`, `-b200`, `-b300`, `-rtx4090`, `-rtx5090`, `-rtxpro6000`, `-mi355x`; add `-x2`, `-x4`, `-x8` for more | The model. The provider or our mapping sets CPU and memory |
| Special | `android`, `omarchy`                                                                                                                                                                 | InstaBox images, also on Gitterm                           |

Short forms: `linux` is the account's default machine. `arm` and `windows` are the smallest one
the account has. `gpu` and `mac` work only when there is one to choose from; otherwise the error
lists them, because guessing could be expensive.

## Accounts

Every account in the settings is usable at once. `account` stays, and now means the default.

```jsonc
"sandbox": {
  "account": "gitterm",
  "accounts": {
    "gitterm": {},
    "modal": { "provider": "modal", "tokenId": "ak-…", "apiKey": "{env:MODAL_TOKEN_SECRET}" },
    "daytona": { "provider": "daytona", "apiKey": "{env:DAYTONA_API_KEY}" },
    "boat": { "provider": "boat", "apiKey": "{env:BOAT_API_KEY}", "enabled": false }
  },
  "machines": {
    "ci": "medium",
    "train": { "account": "modal", "gpu": "H100:2" }
  }
}
```

- **`enabled: false`** hides the account from the agent and refuses new sandboxes on it.
  Sandboxes already running there can still be listed, paused and destroyed, so nothing keeps
  billing out of sight.
- **Without `account`**, the first enabled account is the default. Today that is an error.
- **Size fields on an account** (`size`, `cpu`, `gpu`, `template` and so on) describe its default
  machine. Without any, the default is `medium`. `size` on a Gitterm account stops being a lock;
  other machines need their own approval instead.
- **`machines`** holds the user's own names: a standard name, or an account plus that provider's
  options.

### Finding a machine by name

1. `account/name`, such as `modal/gpu-h100`, is exact.
2. The user's own names.
3. The name on the default account.
4. The name on the other enabled accounts, in the order they are written.

No match fails before anything is created. The error lists what the user has and which providers
offer the missing kind.

Tools that take a sandbox id use the account that created it, from the local record. Today
`refFor` refuses a sandbox of any account but the selected one.

### What the agent sees

`sandbox_list` prints one block per enabled account, never credentials:

```text
gitterm (default), billed to your Gitterm plan
  small 2/4 · medium 4/8 (default) · large 8/16 · windows · gpu-t4 · gpu-rtx4090
modal, billed to your Modal account
  micro to 2xlarge · windows-small to windows-large · gpu-l4, gpu-a10, gpu-h100, …
your names: ci = gitterm/medium · train = modal H100 x2
```

### Approval

"Always" is saved per account and machine, not per project, in `~/.config/gitterm/projects.json`
(`projectApproves` in `packages/sdk/src/project.ts`). `gitterm/gpu-t4` creates that machine,
`gitterm/@default` the account's default one, and `gitterm` alone only uploads to that account and
applies files from it. An approval from before this counts for default machines only. A sandbox
started from a setup snapshot is approved as the machine the snapshot was saved on. A Gitterm
account asks the server which that is; when nobody knows, the approval is for that one snapshot.

## What each provider offers

vCPU / GB. A dash means the provider has no machine that keeps the name's promise.

| Provider     | micro | small          | medium | large             | xlarge             | 2xlarge          | Other kinds                                                                  |
| ------------ | ----- | -------------- | ------ | ----------------- | ------------------ | ---------------- | ---------------------------------------------------------------------------- |
| Gitterm      | -     | 2/4            | 4/8    | 8/16              | -                  | -                | `windows`, `gpu-t4`, `gpu-rtx4090`, `gpu-rtx5090`, `android`, `omarchy`      |
| E2B          | -     | 2/4            | 4/8    | -                 | -                  | -                | None                                                                         |
| Daytona      | 1/2   | 2/4            | 4/8    | 8/16 raised limit | 16/32 raised limit | -                | `windows-micro` to `-medium`, three Macs, seven GPU models                   |
| Vercel       | 1/2   | 2/4            | 4/8    | 8/16 Pro          | 16/32 Enterprise   | 32/64 Enterprise | `arm-*` after an SDK upgrade                                                 |
| Boat         | -     | 2/4            | 4/8    | 8/16 larger plan  | 16/32 larger plan  | -                | None                                                                         |
| exe.dev      | 1/2   | 2/4            | 4/8    | 8/16              | 16/32              | 32/64            | None                                                                         |
| Modal        | 1/2   | 2/4            | 4/8    | 8/16              | 16/32              | 32/64            | `windows-*`, eleven GPU models                                               |
| Blaxel       | 1/2   | 2/4            | 4/8    | -                 | -                  | -                | None                                                                         |
| Namespace    | 1/2   | 2/4            | 4/8    | 8/16              | 16/32              | 32/64            | `arm-*`. It also sells Windows and Macs, which our transport can't start yet |
| boxd         | 1/4   | 2/8            | 4/16   | 8/32              | -                  | -                | None                                                                         |
| InstaBox     | -     | 2/4 paid plans | 4/8    | 8/16 Pro          | 16/32 Builder      | 32/64 Team       | `windows-medium` to `-xlarge`, `mac`, seven GPU models, `android`, `omarchy` |
| ComputeSDK   | 1/2   | 2/4            | 4/8    | 8/16              | 16/32              | 32/64            | Depends on the provider it routes to                                         |
| Google Cloud | -     | 2/8            | 4/16   | 8/32              | 16/64              | -                | None                                                                         |
| AWS          | 1/2   | 2/4            | 4/8    | 8/16              | 16/32              | -                | `arm-*`                                                                      |

Railway is deprecated and gets no names.

## The flow for each provider

"Knows" says how GitTerm learns what the account may run:

- **Asks:** the provider has a call for it. See [Asking a provider](#asking-a-provider).
- **Fixed:** the sizes are the same for every account, so our own list is right without asking.

| Provider        | Knows                                                                                 | Creates                                                                                                                                  | After a run                                        |
| --------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Gitterm         | Asks: the server's machine list, with prices                                          | By name                                                                                                                                  | Pause                                              |
| E2B             | Asks: the team's templates, each with its CPU and memory                              | From a template per size. Own keys use GitTerm's public templates, or the account's `template`                                           | Pause                                              |
| Daytona Linux   | Asks: the largest sandbox allowed. Normally 4 vCPU, 8 GB and 10 GB of disk            | `resources`, always with a 10 GB disk                                                                                                    | Stop, files kept                                   |
| Daytona GPU     | Asks: allowed GPU types, and `gpu-capacity` for what is free now                      | `gpu` and `gpuType`                                                                                                                      | Delete: it can't pause                             |
| Daytona Mac     | Asks: `macModels` and active reservations                                             | Only on a reservation the user already has. Never buys one                                                                               | Stop, files kept                                   |
| Daytona Windows | Asks: the limits for the Windows class. Needs Tier 3 and access from support          | Daytona's `windows-small`, `-medium` and `-large` are our `windows-micro`, `-small` and `-medium`                                        | Stop, files kept                                   |
| Vercel          | Asks for the team's plan: 4 vCPU on Hobby, 8 on Pro, 32 on Enterprise                 | `resources.vcpus`, plus `architecture` for ARM                                                                                           | Delete with an own key, pause when managed         |
| Boat            | Asks: `limits` returns each size with `available` and `reason`                        | `type`: `small`, `default`, `large`, `xlarge`                                                                                            | Stop                                               |
| exe.dev         | Fixed: up to 32 vCPU on every plan for `--sandbox` machines                           | `new --sandbox`: its own capacity, billed by the second on top of the plan. Without a name, a VM that shares the plan's capacity, as now | Pause                                              |
| Modal           | Fixed: up to 64 cores, and the GPU names in its docs                                  | Physical cores: 1 core is 2 vCPU. The size is set as a limit, so the user pays for actual use                                            | Delete: we don't support its pause                 |
| Blaxel          | No call found. The tier's limits show only in its console, so we offer up to `medium` | `memory`; CPU follows from it. 16 GB gives 6 cores, not 8, so names stop at `medium`                                                     | Sleeps by itself after about 15 seconds            |
| Namespace       | Asks: enabled platforms and their vCPU and memory limits                              | `virtualCpu`, `memoryMegabytes`, `machineArch`                                                                                           | Delete: it can't pause                             |
| boxd            | Asks: the org's largest size                                                          | `vcpu`; memory follows from it                                                                                                           | Hibernate                                          |
| InstaBox        | Asks: `/v1/orgs` lists allowed sizes, `/v1/templates` lists systems, GPUs, prices     | `vcpus` and `memMiB`; `gpu` alone for GPUs, so InstaBox picks the template                                                               | Pause. A Mac stops, and its 24-hour minimum stands |
| ComputeSDK      | Asks: a dry run of the create says whether it can be placed                           | Raw CPU and memory. Its own `small` is 1 vCPU, one step below ours                                                                       | Delete: it can't pause                             |
| Google Cloud    | Asks: `machineTypes.list` for the zone                                                | `e2-standard-2`, `-4`, `-8`, `-16`                                                                                                       | Suspend                                            |
| AWS             | Fixed: Fargate has a set list of sizes                                                | Fargate `cpu` and `memory`                                                                                                               | Delete: a pause loses the files                    |

### Asking a provider

| Provider     | Call                                                                                                                          | Where                                     | Our key                                                                            |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------- |
| InstaBox     | `GET /v1/orgs` (`allowedSpecs`), `GET /v1/templates` (`os`, `sizes`, `gpuTypes`)                                              | REST                                      | API key                                                                            |
| Boat         | `GET /limits` (`machineTypes`)                                                                                                | SDK                                       | API key, if its scope allows it                                                    |
| Daytona      | `getOrganizationUsageOverview` (`maxCpuPerSandbox`, `maxMemoryPerSandbox`, `maxDiskPerSandbox`, `allowedGpuTypes`, per class) | API client the SDK installs               | Needs the organization id, which `getCurrentApiKey` may return. Permission unknown |
| boxd         | `orgs.getMachineDefaults()` (`ceilingVcpu`, `ceilingMemoryBytes`)                                                             | SDK                                       | API key                                                                            |
| E2B          | `GET /v2/templates` (`cpuCount`, `memoryMB`)                                                                                  | REST; the SDK has no method for it        | API key                                                                            |
| Namespace    | `UsageService.GetConcurrency` (`platforms`, `limits`)                                                                         | SDK, or the HTTP call our transport makes | Token, if it may read usage                                                        |
| Vercel       | `GET /v2/teams/{teamId}` (`billing.plan`)                                                                                     | REST; not in the sandbox SDK              | Token that can read the team. We already have `teamId`                             |
| ComputeSDK   | `POST /api/v1/sandboxes` with `dryRun: true`                                                                                  | REST                                      | API key                                                                            |
| Google Cloud | `machineTypes.list`                                                                                                           | REST                                      | Needs `compute.machineTypes.list` on our role                                      |

exe.dev also has `billing plan --json`, but the token we sign can't run it, and `--sandbox` machines
don't depend on the plan.

- **When:** on `sandbox_list` and `gitterm sandbox machines`, and before a create by name. Kept for
  a few minutes.
- **If the call fails**, for example because the key can't read limits, the standard names are
  offered instead. Listing machines never blocks creating one.
- **We never create a machine to find out.** A listed machine can still be refused at create, when
  the provider is out of stock or over quota. That refusal creates nothing, and we turn it into a
  plain message that names the machines that would work.

## Wrong today

Found while reading the providers' docs. Each is worth fixing whatever happens to the names.

| Provider     | Today                                                       | Should be                                                                                   |
| ------------ | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Modal        | `cpu: 2` is labelled 2 vCPU                                 | It is 2 physical cores, so 4 vCPU. Every Modal size has twice the CPU we show               |
| Modal        | `gpu-a10g`; no B300 or RTX PRO 6000                         | Modal's docs list `A10`, `B300` and `RTX-PRO-6000`, and no `A10G`                           |
| Daytona      | We set CPU and memory but no disk                           | The default disk is 3 GB, small for a project with dependencies. Ask for 10 GB              |
| Daytona      | `cpu-8` and `cpu-16` offered to everyone                    | Refused unless Daytona raised the org's limit                                               |
| E2B          | `large` is 8 vCPU with 8 GB                                 | The same memory as `medium`, so it can't fix an out-of-memory build. Rename it `cpu-large`  |
| E2B, own key | The default is `base`, 2 vCPU and 512 MB                    | Too little for most builds. Default to `medium`                                             |
| InstaBox     | Mac shown as 16 GB and 128 GB of disk                       | 24 GB and 256 GB                                                                            |
| InstaBox     | Three GPUs, with fixed templates; RTX 4090 shown with 20 GB | Seven: L4, H100, RTX PRO 6000, A100, RTX 5090, RTX 4090, T4. The RTX 4090 machine has 24 GB |
| InstaBox     | One Windows size                                            | Three: 4, 8 and 16 vCPU                                                                     |
| ComputeSDK   | We send a disk size as `diskMb`                             | Its API calls it `ephemeralDiskMb`. No seeded machine sets one, so nothing is affected yet  |
| Vercel       | We cap a sandbox at 5 hours                                 | 45 minutes on Hobby, 24 hours on Pro and Enterprise                                         |

## `gitterm sandbox run`

```sh
gitterm sandbox machines                                   # every name this user can use
gitterm sandbox run "bun test" --on linux,windows,train    # the same command on each
```

1. **Resolve** every name, across accounts. Any miss stops here.
2. **Count** the sandboxes needed per account against `maxSandboxes` once. `create` lists and then
   checks, so parallel creates could each pass. The default goes from 2 to 5 per account.
3. **Ask once**, listing each machine, who pays, the price where known, and any minimum lease.
4. **Capture the checkout once**, so every machine tests the same files.
5. **Per machine, in parallel:** reuse an idle sandbox of this project on that machine, or create
   one; upload; run. `SandboxRecord` needs a `machine` field for this.
6. **Report** one row per machine: passed, failed with its exit code, or couldn't start and why.
   One failure never stops the others. The command fails if any row did.
7. **Pause or delete** each one, as in the table above. `--keep` leaves them running.

The same function in `@gitterm/sdk/sandbox` backs the CLI, OpenCode's and Pi's `sandbox_run`, and
the `gitterm-sandbox` skill that Codex and Claude Code read. That skill never mentions machines
today.

## Moving existing names

Rows are linked by id, so workspaces, snapshots and prices carry over. Compute's keys don't
change, so gitterm.dev's prices and billing history don't either.

| Provider                                                | Old to new                                                                                                                                                            |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Boat, InstaBox                                          | `standard` to `medium`. InstaBox also: `windows` to `windows-medium`, `macos` to `mac`                                                                                |
| E2B                                                     | `standard` to `medium`, `large` to `cpu-large`                                                                                                                        |
| Modal                                                   | `standard` to `medium`, `windows-2`, `-4` and `-8` to `windows-medium`, `-large` and `-xlarge`, `gpu-a10g` to `gpu-a10`; labels fixed, memory raised to 2 GB per vCPU |
| Vercel, Namespace, Blaxel, exe.dev, ComputeSDK, Daytona | `small` to `micro`, `standard` to `small`, `large` to `medium`, `cpu-8` to `large`, `cpu-16` to `xlarge`, `cpu-32` to `2xlarge`                                       |
| Daytona                                                 | `windows-small`, `-medium` and `-large` to `windows-micro`, `-small` and `-medium`; Macs and GPUs respelled                                                           |
| Namespace                                               | `arm64-2`, `-4` and `-8` to `arm-small`, `arm-medium` and `arm-large`                                                                                                 |
| boxd                                                    | `small` to `micro`, `standard` to `small`, `large` to `medium`, `xlarge` to `large`                                                                                   |
| Google Cloud, AWS                                       | Google Cloud: `standard` to `small`, `large` to `medium`. AWS: `standard` to `micro`                                                                                  |

- `standard` keeps working and means the provider's default. Old names that aren't reused also
  keep working.
- **`small` and `large` change meaning** on Daytona, Vercel, Namespace, Blaxel, exe.dev, ComputeSDK,
  boxd and Google Cloud. They can't be aliased, so this goes in the release notes. It affects
  self-hosted servers only.
- **The migration must run before the new seed.** The seed updates rows by key, so the other order
  would resize machines in place. Production migrations don't run on deploy.
- A row an admin added under a name we now need keeps its name, and ours is skipped.

## Build order

1. **Approval per machine**, and `machine` on the local sandbox and snapshot records. Built.
2. **Shared catalog** in `@gitterm/schema`, used by the seed and the SDK, with the fixes and the
   migration.
3. **All accounts at once:** `enabled`, `machines`, name lookup, `gitterm sandbox machines`, and the
   new `sandbox_list`. `gitterm sandbox setup` adds an account and asks which is the default,
   instead of replacing the selected one.
4. **`sandbox run`** in the SDK, CLI, OpenCode, Pi and the skill.
5. **Later:** newer Vercel SDK for ARM, newer Daytona SDK for B200 and L40S, and Namespace Macs and
   Windows. Namespace is the only provider here that bills a Mac by the minute.

## To check live

These need real provider keys and cost a little:

- E2B: another team's key can start GitTerm's public templates.
- Modal: a CPU and memory limit without a reservation behaves as described, and whether `A10G` is
  still accepted.
- Daytona: a 10 GB disk works on a new organization.
- exe.dev: our token can run `new --sandbox`.
- ComputeSDK: raw CPU and memory are honored by the providers it routes to.
- The calls under [Asking a provider](#asking-a-provider) work with an ordinary key. They were
  confirmed in each SDK or API spec, not called.

## Sources

- [Boat sizes](https://docs.boat.dev/machines),
  [InstaBox sizes](https://instabox.sh/docs/machines/sizes),
  [GPUs](https://instabox.sh/docs/machines/gpu),
  [Macs](https://instabox.sh/docs/machines/macos),
  [Windows](https://instabox.sh/docs/machines/windows)
- [Daytona limits](https://www.daytona.io/docs/en/limits),
  [sandboxes](https://www.daytona.io/docs/en/sandboxes),
  [GPUs](https://www.daytona.io/docs/en/gpu-sandboxes),
  [Windows](https://www.daytona.io/docs/en/windows-sandboxes),
  [Macs](https://www.daytona.com/docs/macos-sandboxes)
- [Modal resources](https://modal.com/docs/guide/sandbox-resources),
  [GPUs](https://modal.com/docs/guide/gpu),
  [Windows](https://modal.com/docs/guide/sandbox-windows)
- [Vercel limits](https://vercel.com/docs/sandbox/pricing),
  [architectures](https://vercel.com/docs/sandbox/concepts/images),
  [E2B limits](https://e2b.dev/docs/billing),
  [boxd sizes](https://docs.boxd.sh/guides/resources)
- [Namespace shapes](https://namespace.so/docs/architecture/compute/machine-shapes),
  [limits](https://namespace.so/docs/architecture/compute/resource-limits),
  [exe.dev sandboxes](https://exe.dev/docs/standalone-vms),
  [Blaxel sandboxes](https://docs.blaxel.ai/Sandboxes/Overview)
- [AWS Fargate sizes](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-tasks-services.html).
  ComputeSDK's size names come from its blog posts; its
  [API spec](https://platform.computesdk.com/api/v1/openapi.json) has the dry run.
