---
title: Sandbox providers
nav: Compare providers
description: Which providers run Gitterm sandboxes, what each one supports, and the limits that change how you use them.
---

## Choose a provider

- **Use Gitterm Cloud** to run jobs without a provider key. Pick a machine size and pay from [prepaid credits](/docs/cloud/plans-and-billing).
- **Bring your own key** to pay the provider directly. Select a provider in the table below for its setup steps. Modal needs a token ID and secret, and Blaxel needs a workspace name as well as a key.
- **Self-host Gitterm** to run in your own infrastructure, including [Google Cloud](/docs/self-hosting/google-cloud) and [AWS](/docs/self-hosting/providers#aws). Your admin decides which providers you can use.

Need a GPU, a Mac, Windows or Arm? See [Machines](#machines). To run the agent itself remotely, choose a [workspace provider](/docs/workspaces/overview#providers).

## Capabilities

| Provider                                 | Accounts        | Image                                                 | Abandoned sandbox                                                  | Previews                           |
| ---------------------------------------- | --------------- | ----------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------- |
| [E2B](/docs/providers/e2b)               | Managed, direct | `base` template                                       | Deleted at the lifetime                                            | Private or public                  |
| [Daytona](/docs/providers/daytona)       | Managed, direct | `node:22-bookworm-slim`                               | Deleted at the lifetime                                            | Private or public                  |
| [Vercel](/docs/providers/vercel)         | Managed, direct | `node24` runtime                                      | Stopped at the lifetime; files discarded                           | Always public                      |
| [Boat](/docs/providers/boat)             | Managed, direct | Boat base image                                       | Stopped and archived at the lifetime; storage kept until destroyed | Always private                     |
| [exe.dev](/docs/providers/exedev)        | Managed, direct | `node:22-bookworm`                                    | Never deleted by the provider                                      | Always private, ports 3000 to 9999 |
| [Modal](/docs/providers/modal)           | Managed, direct | `node:22-bookworm`                                    | Deleted at the lifetime                                            | Always private                     |
| [Blaxel](/docs/providers/blaxel)         | Managed, direct | `blaxel/ts-app`                                       | Deleted at the lifetime                                            | Always private                     |
| [Namespace](/docs/providers/namespace)   | Managed, direct | `node:22-bookworm`                                    | Destroyed at the lifetime                                          | Always public                      |
| [ComputeSDK](/docs/providers/computesdk) | Managed, direct | The chosen provider's default                         | Ended at the lifetime                                              | Always public                      |
| [boxd](/docs/providers/boxd)             | Managed, direct | boxd Ubuntu 24.04 VM                                  | Deleted at the lifetime                                            | Private or public                  |
| [InstaBox](/docs/providers/instabox)     | Managed, direct | InstaBox Debian Firecracker microVM                   | Deleted at the lifetime                                            | Private or public                  |
| [AWS](/docs/self-hosting/providers#aws)  | Managed only    | `node:22-bookworm-slim` with Gitterm's command server | Never deleted by the provider                                      | Always private, port 8080 reserved |
| Google Cloud                             | Managed only    | Private Compute Engine VM                             | Never deleted by the provider                                      | Private or public                  |
| Gitterm                                  | Managed only    | Gitterm sandbox                                       | Gitterm stops it at the lifetime                                   | Private or public                  |

- **Gitterm** is available only on gitterm.dev. **Google Cloud** and **AWS** need a self-hosted server.
- **Modal**, **Namespace** and **ComputeSDK** run sandboxes only. See [What each provider runs](#what-each-provider-runs).
- **ComputeSDK** places each sandbox on one of many providers, by your saved routing in ComputeSDK Settings. Setting `providerOrder` bypasses that routing and uses your connected provider keys; see [ComputeSDK](/docs/providers/computesdk#pick-your-providers).
- **Lifetime** is the time you set with `lifetimeMinutes` when creating the sandbox. The maximum is 24 hours. The provider's own plan can allow less: 45 minutes on Vercel's Hobby plan, 1 hour on E2B's.
- **Abandoned sandbox** is what the provider does on its own if OpenCode crashes or your machine goes offline.
- **Previews:** the column shows direct accounts where the provider has them. "Private or public" is chosen when the sandbox is created, with `publicPreviews`. A private preview rejects requests without an access header (a cookie on Boat). On an always-private provider, `publicPreviews` has no effect. With a managed account, Boat, exe.dev and Blaxel previews can be public too, because Gitterm serves them. See [Previews by provider](/docs/sandboxes/jobs-and-previews#previews-by-provider).

## What each provider runs

A cloud workspace sleeps between sessions and wakes with its files, so it needs a provider that can pause a machine. A sandbox is disposable, so any provider can run one.

| Runs                     | Providers                                                                               |
| ------------------------ | --------------------------------------------------------------------------------------- |
| Workspaces and sandboxes | Gitterm, E2B, Daytona, Vercel, Boat, exe.dev, Blaxel, boxd, InstaBox, AWS, Google Cloud |
| Sandboxes only           | Modal, Namespace, ComputeSDK                                                            |

On a self-hosted server, a sandboxes-only provider is marked **Sandboxes only** in the admin panel. It's offered for sandboxes but never in the workspace pickers, and it can't be the default workspace provider. gitterm.dev runs both on Gitterm's own machines.

## Cleanup after a crash

The "Abandoned sandbox" column matters most for direct accounts:

- **Managed:** Gitterm terminates every sandbox at its lifetime, whatever the provider does.
- **Direct:** only the provider can clean up. exe.dev never does. A direct exe.dev account must set `"allowUnboundedLifetime": true` to accept that a crashed sandbox keeps running and billing. Otherwise creation is refused.

> [!WARNING]
> With a direct exe.dev account, always destroy sandboxes yourself with `sandbox_destroy`. Find leftovers with `sandbox_list`.

## Pausing (managed only)

A managed sandbox pauses after your account's idle timeout. Paused time is not billed as active. It resumes on its next use: when the agent syncs, runs a command, reads a job, opens a preview, or downloads an artifact. From the CLI you can also run `gitterm sandbox resume <sandboxId>`.

| Provider                                          | On pause                                                                                         |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| E2B, Daytona, Vercel, Boat, exe.dev, Blaxel, boxd | Files are kept.                                                                                  |
| Gitterm, Google Cloud                             | Files are kept. Google Cloud also keeps running processes, unless the VM has to start cold.      |
| InstaBox                                          | Linux keeps memory and running processes. A Mac stops instead and keeps only its files.          |
| AWS                                               | Files and processes are discarded. Sync again after it resumes. Earlier jobs are gone.           |
| Modal, Namespace, ComputeSDK                      | Deleted instead of paused, because these providers can't pause. The agent creates a new sandbox. |

Direct sandboxes are never paused or resumed.

## Machines

On a managed account, `sandbox_list` and `gitterm sandbox account` list the machines you can pick, with their operating system, CPU architecture, GPU and hourly price. The agent passes one as `machine` to `sandbox_create` (or `gitterm sandbox create --machine <key>`), and you approve it. Leave it out for your account's default, which is always an ordinary Linux machine. If you set `size` on the account, that machine is the only one.

A name means the same on every provider. Each one has some of these:

| Name                                                     | Machine                                                                   |
| -------------------------------------------------------- | ------------------------------------------------------------------------- |
| `micro`, `small`, `medium`, `large`, `xlarge`, `2xlarge` | Linux with 1, 2, 4, 8, 16 or 32 vCPU, and 2 GB of memory per vCPU or more |
| `arm-` or `windows-` and a size, such as `windows-large` | The same sizes on Linux ARM64 or Windows                                  |
| `mac`, `mac-m4`, `mac-m4pro-24gb`, `mac-m4pro-48gb`      | A Mac                                                                     |
| `gpu-` and a model, such as `gpu-t4` or `gpu-rtx4090`    | A Linux machine with that GPU                                             |

`linux` is the default machine, and `windows` or `arm` the smallest one your account has. `gpu` and `mac` work when there is only one to choose from. An admin of a self-hosted server can add machines under other names.

| Machine               | Providers                | Notes                                                                                                                                                                                                                          |
| --------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| macOS (M4)            | Daytona                  | Needs an active Daytona Mac reservation with a free slot. Gitterm never buys one. The project lives in `/Users/Shared/gitterm`.                                                                                                |
| macOS (Apple Silicon) | InstaBox                 | A dedicated Mac with 24 GiB memory, 256 GiB disk and Xcode CLT. Needs an InstaBox Pro plan or higher and `"acceptMinimumLease": true`: each Mac is billed for at least 24 hours. The project lives in `/Users/Shared/gitterm`. |
| Windows               | Daytona, Modal, InstaBox | Daytona needs Windows access (Tier 3 or higher). Commands run in Bash through Cygwin; `powershell.exe` and Windows programs work too. No setup snapshots.                                                                      |
| GPU                   | Daytona, Modal, InstaBox | Daytona GPU sandboxes can't pause or save snapshots, and are deleted at their lifetime. On InstaBox, set `gpu`, such as `l4` or `l4:2`.                                                                                        |
| Linux ARM64           | Namespace                |                                                                                                                                                                                                                                |
| Larger Linux          | Most providers           | Up to 32 vCPU, depending on the provider.                                                                                                                                                                                      |

When a specialty machine can't start, the error says why: no reservation or free slot, the feature isn't enabled on the provider account, or no capacity.

## Provider notes

**Gitterm.** On gitterm.dev, choose a machine size without setting up a separate provider account. Gitterm sends job updates as commands finish.

**Google Cloud.** The server and worker need access to your project. Choose a zone and subnet in [Google Cloud setup](/docs/self-hosting/google-cloud). Suspended VMs still incur storage charges.

**E2B.** E2B deletes the sandbox at its lifetime even while it is busy. Reconnecting cannot extend that deadline.

**Daytona.** Set `snapshot` to start from a Daytona snapshot instead of the default image. With your own key, set one of `macModel` (`m4-10c-16g`, `m4pro-12c-24g` or `m4pro-12c-48g`), `windows` (`windows-small`, `windows-medium` or `windows-large`) or `gpu` (such as `H100`) for a specialty machine. macOS uses Daytona's v2 API: on a self-hosted Daytona, set `DAYTONA_V2_API_URL`.

**Vercel.** Previews are always public URLs. Create the sandbox with public previews, approved when the agent asks or by the `publicPreviews` option, or `sandbox_preview` fails. A Vercel sandbox allows five tags, so the purpose and session labels may be dropped.

**Boat.** The base image cannot be replaced. It includes coding agent CLIs (`claude`, `codex`, `opencode`). Gitterm never starts them and gives them no credentials. At its lifetime the sandbox is archived, not deleted, and the storage remains until you destroy it. Boat has no labels, so the owning account is kept as a hash in the sandbox name.

**exe.dev.** Without `apiKey`, the account signs its own token with the SSH key that `ssh exe.dev` uses. A token you create yourself needs the commands `new`, `ls`, `ssh`, `pause`, `resume`, and `rm`, plus `ssh-key generate-api-key` for private previews. List subcommands in full: `ssh-key` alone allows none of them. Each private preview adds a key for its VM to your exe.dev account. If the token also has `ssh-key list` and `ssh-key remove`, destroying the sandbox removes that key; otherwise it stays until it expires with your token. Self-signed tokens include all of these commands.

Each exe.dev request is limited to 30 seconds and 64 KB and takes about 2 seconds, so longer commands run detached and files upload in parts: a 10 MiB upload takes about 40 seconds. Previews support ports 3000 to 9999. exe.dev has no labels, so the owning account is kept as a hash in the sandbox name.

**Modal.** The account needs `tokenId` as well as `apiKey`, which is the token secret. Previews are always private: they need a connect-token cookie, which the local proxy adds. Set `gpu`, such as `L4`, for a GPU sandbox, or `windows: true` for Windows Server 2025.

**Blaxel.** The account needs `workspace`. Only Blaxel's own images boot, not plain registry images; the default is `blaxel/ts-app` (Node 22). About 15 seconds after its last connection a sandbox goes to standby by itself, keeping memory and processes, and wakes on the next request. Files are kept in memory, which takes up to half of the sandbox's memory. Private previews need the `X-Blaxel-Preview-Token` header.

**Namespace.** Previews are always public URLs, so create the sandbox with public previews or `sandbox_preview` fails. Namespace has no file API, so files move inside commands, in 64 KiB parts. Set `arch` to `arm64` for an Arm machine.

**boxd.** Each sandbox is an isolated KVM microVM running boxd's Ubuntu 24.04 image (or a custom `image` or named `snapshot`). Pausing hibernates the VM to disk, keeping memory and running processes while billing only for disk written. Previews use subdomain proxies (`p<port>.<machine>.boxd.sh`): private previews require a member API key (boxd issues a short-lived `bxdm_` machine token sent in `Authorization: Bearer`); public previews work with any key. Set `region` (such as `fra` or `nyc`), `org`, or `baseURL` for a self-hosted cluster.

**InstaBox.** Linux sandboxes are Firecracker microVMs running InstaBox's Debian image (4 vCPU, 8 GiB memory, 20 GiB `/data`), with the home in `/data/home`. Pausing suspends the VM, keeping memory and running processes. Private previews need an InstaBox port token in `Authorization: Bearer`, which Gitterm's local proxy adds. Set `vcpus` and `memMiB` for a larger machine on a paid InstaBox plan, `gpu` (such as `l4`) for a GPU, or `template` or `snapshot` to start from another image. Set `macOS: true` with `acceptMinimumLease: true` for a dedicated Apple Silicon Mac on the Pro plan or higher. InstaBox leases each Mac for at least 24 hours and bills that whole lease, even if the sandbox is deleted sooner. A Mac can't suspend, so pausing stops it and keeps its files. Set `orgId` to bill another organization, or `baseURL` for another API endpoint.

**AWS.** Managed only, because it runs on the Gitterm deployment's ECS cluster and load balancer. AWS has no command API, so the sandbox runs a small Gitterm command server. It is not an agent, port 8080 is reserved for it, and it accepts requests only with a token derived from the server's `ENCRYPTION_MASTER_KEY` (or `BETTER_AUTH_SECRET` when that isn't set).
