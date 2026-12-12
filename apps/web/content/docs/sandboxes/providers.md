---
title: Sandbox providers
nav: Providers
description: Which providers run Gitterm sandboxes, what each one supports, and the limits that change how you use them.
---

This page compares the providers that can run a sandbox for your local agent. Use it to pick a provider, and to know what happens to a sandbox you forget about. The account fields each provider needs are in [Account fields](/docs/reference/opencode-plugin#account-fields).

## Capabilities

| Provider  | Accounts        | Image                                                 | Abandoned sandbox                                                  | Previews                           |
| --------- | --------------- | ----------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------- |
| E2B       | Managed, direct | `base` template                                       | Deleted at the lifetime                                            | Private or public                  |
| Daytona   | Managed, direct | `node:22-bookworm-slim`                               | Deleted at the lifetime                                            | Private or public                  |
| Vercel    | Managed, direct | `node24` runtime                                      | Stopped at the lifetime; files discarded                           | Always public                      |
| Boat      | Managed, direct | Boat base image                                       | Stopped and archived at the lifetime; storage kept until destroyed | Always private                     |
| exe.dev   | Managed, direct | `node:22-bookworm`                                    | Never deleted by the provider                                      | Always private, ports 3000 to 9999 |
| Modal     | Managed, direct | `node:22-bookworm`                                    | Deleted at the lifetime                                            | Always private                     |
| Blaxel    | Managed, direct | `blaxel/ts-app`                                       | Deleted at the lifetime                                            | Always private                     |
| Namespace | Managed, direct | `node:22-bookworm`                                    | Destroyed at the lifetime                                          | Always public                      |
| boxd      | Managed, direct | boxd Ubuntu 24.04 VM                                  | Deleted at the lifetime                                            | Private or public                  |
| Railway   | Managed, direct | `node:22-bookworm-slim` with Gitterm's command server | Never deleted by the provider                                      | Always private, port 8080 reserved |
| AWS       | Managed only    | `node:22-bookworm-slim` with Gitterm's command server | Never deleted by the provider                                      | Always private, port 8080 reserved |

- **Railway** is deprecated and will be removed in a later release. Use another provider for new accounts.
- **Modal** and **Namespace** can't pause a sandbox, so they run sandboxes but not workspaces. gitterm.dev doesn't offer them on its plans; a self-hosted deployment can. See [Pausing](#pausing-managed-only).
- **Lifetime** is the time you set with `lifetimeMinutes` when creating the sandbox. The maximum is 24 hours on every provider except Vercel, where it is 5 hours.
- **Abandoned sandbox** is what the provider does on its own if OpenCode crashes or your machine goes offline.
- **Previews:** the column shows direct accounts. "Private or public" is chosen when the sandbox is created, with `publicPreviews`. A private preview rejects requests without an access header (a cookie on Boat). On an always-private provider, `publicPreviews` has no effect. With a managed account, Gitterm serves E2B, Daytona, Boat, exe.dev, Blaxel, and boxd previews, so those can be private or public too. See [Previews by provider](/docs/sandboxes/jobs-and-previews#previews-by-provider).

## Cleanup after a crash

The "Abandoned sandbox" column matters most for direct accounts:

- **Managed:** Gitterm terminates every sandbox at its lifetime, whatever the provider does.
- **Direct:** only the provider can clean up. exe.dev and Railway never do. A direct account on either must set `"allowUnboundedLifetime": true` to accept that a crashed sandbox keeps running and billing. Otherwise creation is refused.

> [!WARNING]
> With a direct exe.dev or Railway account, always destroy sandboxes yourself with `sandbox_destroy`. Find leftovers with `sandbox_list`.

## Pausing (managed only)

A managed sandbox pauses after your plan's idle timeout. Paused time is not billed as active. It resumes on its next use: when the agent syncs, runs a command, reads a job, opens a preview, or downloads an artifact. From the CLI you can also run `gitterm sandbox resume <sandboxId>`.

| Provider                                          | On pause                                                                                         |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| E2B, Daytona, Vercel, Boat, exe.dev, Blaxel, boxd | Files are kept.                                                                                  |
| Railway, AWS                                      | Files and processes are discarded. Sync again after it resumes. Earlier jobs are gone.           |
| Modal, Namespace                                  | Deleted instead of paused, because these providers can't pause. The agent creates a new sandbox. |

Direct sandboxes are never paused or resumed.

## Machines

On a managed account, `sandbox_list` and `gitterm sandbox account` list the machines you can pick, with their operating system, CPU architecture, GPU and hourly price. The agent passes one as `machine` to `sandbox_create` (or `gitterm sandbox create --machine <key>`), and you approve it. Leave it out for your plan's default, which is always an ordinary Linux machine. If you set `size` on the account, that machine is the only one.

| Machine      | Providers      | Notes                                                                                                                                                     |
| ------------ | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS (M4)   | Daytona        | Needs an active Daytona Mac reservation with a free slot. Gitterm never buys one. The project lives in `/Users/Shared/gitterm`.                           |
| Windows      | Daytona, Modal | Daytona needs Windows access (Tier 3 or higher). Commands run in Bash through Cygwin; `powershell.exe` and Windows programs work too. No setup snapshots. |
| GPU          | Daytona, Modal | Daytona GPU sandboxes can't pause or save snapshots, and are deleted at their lifetime.                                                                   |
| Linux ARM64  | Namespace      |                                                                                                                                                           |
| Larger Linux | Most providers | Up to 32 vCPU, depending on the provider.                                                                                                                 |

When a specialty machine can't start, the error says why: no reservation or free slot, the feature isn't enabled on the provider account, or no capacity.

## Provider notes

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

**Railway.** Railway has no command API, so the sandbox runs a small Gitterm command server. It is not an agent. It accepts requests only with a token derived from your Railway token and the sandbox name. Port 8080 is reserved for it.

**AWS.** Managed only, because it runs on the Gitterm deployment's ECS cluster and load balancer. It uses the same command server as Railway, with a token derived from the deployment's encryption key.
