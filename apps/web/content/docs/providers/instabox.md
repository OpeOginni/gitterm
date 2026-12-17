---
title: InstaBox sandboxes for coding agents
nav: InstaBox
description: Give OpenCode, Pi, Codex and Claude Code remote InstaBox sandboxes, including GPUs and dedicated Apple Silicon Macs, with your own InstaBox API key. Set it up with the gitterm CLI, a config file or the SDK; InstaBox bills you directly.
---

[InstaBox](https://instabox.sh) runs persistent cloud machines: Linux Firecracker microVMs, GPU machines, and dedicated Apple Silicon Macs. Use your own InstaBox account to give OpenCode, Pi, Codex and Claude Code remote sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine. You can also run cloud workspaces on it from the SDK or a self-hosted Gitterm server. InstaBox bills you directly, and you don't need a Gitterm account.

## At a glance

| What                | InstaBox                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------- |
| Sandboxes           | Yes, with your own key or on a self-hosted Gitterm server                                         |
| Cloud workspaces    | With the SDK's direct mode or a self-hosted Gitterm server                                        |
| Default image       | InstaBox's Debian Firecracker microVM: 4 vCPU, 8 GiB memory, 20 GiB `/data`                       |
| Previews            | Private or public, chosen when the sandbox is created                                             |
| Setup snapshots     | Yes, on Linux and macOS                                                                           |
| Pause               | Linux keeps memory and processes; macOS stops and keeps files                                     |
| Abandoned sandbox   | InstaBox deletes it at its lifetime                                                               |
| Longest lifetime    | 24 hours                                                                                          |
| Specialty machines  | Android 14 (`android`), Omarchy / Arch Linux (`omarchy`), Windows, GPU, and macOS (Apple Silicon) |
| CLI login supported | No                                                                                                |

## Get an InstaBox API key

1. Sign in to the [InstaBox dashboard](https://dashboard.instabox.sh) and open [API keys](https://dashboard.instabox.sh/api-keys).
2. Create a key with the `machines:read`, `machines:write`, `machines:delete` and `machines:exec` scopes. For [setup snapshots](/docs/sandboxes/setup#setup-snapshots), also add `images:read` and `images:write`. Copy the key. It starts with `ibk_`.
3. Put it in an environment variable where your agent starts:

   ```sh
   export INSTABOX_API_KEY=ibk_...
   ```

Machines are created and billed in the key's organization unless you set `orgId`.

## Use it from your agent

This gives OpenCode, Pi, Codex or Claude Code remote InstaBox sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine.

1. Set up your agents, if you haven't:

   ```sh
   npx @gitterm/cli@latest setup
   ```

2. Choose InstaBox:

   ```sh
   gitterm sandbox setup
   ```

   Pick **InstaBox**. Paste the key (saved in a file only you can read) or name the variable that holds it, such as `INSTABOX_API_KEY`.

   You should see `Sandboxes run on InstaBox, charged to your InstaBox account (no Gitterm account or credits used).` and where the settings were saved.

3. Restart your agent and ask it `Which sandbox account are you using?`. In a terminal, `gitterm sandbox account` shows the same.

### Settings by hand

The settings are the same for every agent; only where they go differs. For Pi, Codex, Claude Code and the CLI, `~/.config/gitterm/sandbox.json`:

```json
{ "provider": "instabox", "apiKey": "{env:INSTABOX_API_KEY}" }
```

For OpenCode, the same object under `sandbox` in the `@gitterm/opencode` plugin options:

```jsonc
{
  "plugins": [
    {
      "package": "@gitterm/opencode",
      "options": { "sandbox": { "provider": "instabox", "apiKey": "{env:INSTABOX_API_KEY}" } },
    },
  ],
}
```

`apiKey` takes `{env:VAR}` or `{file:path}`. A literal key in `sandbox.json` is refused.

For an 8 vCPU, 16 GiB machine (InstaBox Pro plan or higher):

```json
{ "provider": "instabox", "apiKey": "{env:INSTABOX_API_KEY}", "vcpus": 8, "memMiB": 16384 }
```

For a GPU machine:

```json
{ "provider": "instabox", "apiKey": "{env:INSTABOX_API_KEY}", "gpu": "l4" }
```

For Android 14 (with `adb` and an emulator on the desktop) or Omarchy (Arch Linux with Hyprland):

```json
{ "provider": "instabox", "apiKey": "{env:INSTABOX_API_KEY}", "template": "android" }
```

```json
{ "provider": "instabox", "apiKey": "{env:INSTABOX_API_KEY}", "template": "omarchy" }
```

### macOS

InstaBox leases a dedicated Apple Silicon Mac (16 GiB memory, 128 GiB disk, Xcode Command Line Tools) on the InstaBox **Pro plan or higher**. Apple's license requires a minimum 24-hour lease per Mac, so InstaBox bills each Mac for at least 24 hours (about $12 at InstaBox's rate), even if you stop or delete it sooner. Gitterm stops and deletes a Mac right away when you ask; that doesn't lower the 24-hour charge.

Gitterm refuses to start a Mac unless the account also sets `"acceptMinimumLease": true`, so no one leases one by accident:

```json
{
  "provider": "instabox",
  "apiKey": "{env:INSTABOX_API_KEY}",
  "macOS": true,
  "acceptMinimumLease": true
}
```

The project lives in `/Users/Shared/gitterm`. A Mac has a fixed size, so `vcpus`, `memMiB` and `gpu` don't apply.

### Account fields

| Field                | Required           | Default                   | What it does                                                                            |
| -------------------- | ------------------ | ------------------------- | --------------------------------------------------------------------------------------- |
| `provider`           | Yes                | None                      | `instabox`                                                                              |
| `apiKey`             | Yes                | None                      | Your InstaBox API key, as `{env:VAR}` or `{file:path}`                                  |
| `orgId`              | No                 | The key's organization    | The InstaBox organization machines are created and billed in                            |
| `baseURL`            | No                 | `https://api.instabox.sh` | A different InstaBox API endpoint                                                       |
| `template`           | No                 | The default Linux image   | An InstaBox template id                                                                 |
| `snapshot`           | No                 | None                      | An InstaBox snapshot every sandbox starts from. The agent then doesn't manage snapshots |
| `vcpus`              | No                 | `4`                       | vCPUs, on paid InstaBox plans                                                           |
| `memMiB`             | No                 | `8192`                    | Memory in MiB, on paid InstaBox plans                                                   |
| `gpu`                | No                 | None                      | A GPU selector, such as `l4` or `l4:2`                                                  |
| `macOS`              | No                 | `false`                   | A dedicated Apple Silicon Mac instead of Linux                                          |
| `acceptMinimumLease` | With `macOS: true` | `false`                   | Accepts InstaBox's 24-hour minimum Mac lease                                            |

A sandbox started from a snapshot keeps the snapshot's size, so `vcpus`, `memMiB` and `gpu` don't apply then.

Settings that apply to every account, such as `limits`, `snapshots` and `publicPreviews`, are in [Sandbox options](/docs/reference/opencode-plugin#sandbox-options).

## Use it from the SDK

### Sandboxes

`@gitterm/sdk/sandbox` creates InstaBox sandboxes from your own code, with no agent inside:

```ts
import {
  captureSource,
  createSandboxBackend,
  createSandboxClient,
  resolveSandboxAccount,
} from "@gitterm/sdk/sandbox";

const account = await resolveSandboxAccount({
  provider: "instabox",
  apiKey: "{env:INSTABOX_API_KEY}",
});
const sandboxes = createSandboxClient({ backend: createSandboxBackend(account) });

const sandbox = await sandboxes.create({ name: "ci", lifetimeMinutes: 30 });
await sandboxes.sync(sandbox, await captureSource(process.cwd()));
const job = await sandboxes.exec(sandbox, { command: "npm test", waitMs: 300_000 });
console.log(job.state.status, job.log.text);
await sandboxes.destroy(sandbox);
```

### Cloud workspaces without a Gitterm server

`@gitterm/sdk/direct` runs OpenCode workspaces on your InstaBox account. Your app keeps the state and cleans up. A paused Linux workspace keeps its memory and processes; a paused Mac is stopped and keeps its files. The agent URL is a public InstaBox port, protected by the workspace password. Other ports you open stay private.

```ts
import { createDirectGittermClient } from "@gitterm/sdk/direct";

const direct = createDirectGittermClient({
  provider: { type: "instabox", apiKey: process.env.INSTABOX_API_KEY! },
});
```

For a Mac:

```ts
const direct = createDirectGittermClient({
  provider: {
    type: "instabox",
    apiKey: process.env.INSTABOX_API_KEY!,
    macOS: true,
    acceptMinimumLease: true,
  },
});
```

| Field                    | Required           | Default                      | What it does                                 |
| ------------------------ | ------------------ | ---------------------------- | -------------------------------------------- |
| `apiKey`                 | Yes                | None                         | Your InstaBox API key, as the value          |
| `orgId`                  | No                 | The key's organization       | The organization machines are billed in      |
| `baseURL`                | No                 | `https://api.instabox.sh`    | A different InstaBox API endpoint            |
| `template`               | No                 | The default Linux image      | An InstaBox template id                      |
| `snapshot`               | No                 | None                         | A snapshot every workspace starts from       |
| `vcpus`, `memMiB`, `gpu` | No                 | `4`, `8192`, none            | Size and GPU, as in the account fields above |
| `macOS`                  | No                 | `false`                      | A dedicated Apple Silicon Mac                |
| `acceptMinimumLease`     | With `macOS: true` | `false`                      | Accepts the 24-hour minimum Mac lease        |
| `runtimeSetupCommands`   | No                 | Installs OpenCode with `npm` | Commands to run before the agent starts      |
| `timeoutMs`              | No                 | 1 hour                       | How long a short-lived workspace lives       |

See [Direct provider mode](/docs/reference/sdk#direct-provider-mode).

## Things to know

- Each Linux sandbox is a Firecracker microVM. Its home is `/data/home`, on the 20 GiB `/data` disk.
- Previews are private or public, chosen when the sandbox is created. A private preview needs an InstaBox port token in `Authorization: Bearer`, which Gitterm's local proxy adds. See [Previews by provider](/docs/sandboxes/jobs-and-previews#previews-by-provider).
- A managed Linux sandbox or workspace suspends when it pauses, keeping memory and running processes. A Mac can't suspend, so it stops instead: files are kept, processes are not.
- Direct sandboxes are never paused. InstaBox deletes them at their lifetime.
- **macOS** needs an InstaBox Pro plan or higher and `acceptMinimumLease: true`. Each Mac is billed for at least 24 hours. Stopping or deleting one early happens at once, but the 24-hour minimum is still charged.
- **Larger Linux machines** (`vcpus`, `memMiB`) need a paid InstaBox plan.
- [Setup snapshots](/docs/sandboxes/setup#setup-snapshots) work with your own key and on a server, on Linux and macOS. A Mac snapshot can keep tools that take long to install, such as the full Xcode.
- Workspaces on InstaBox don't offer SSH editor access.

## Other ways to use InstaBox

- **Without an InstaBox account:** Gitterm Cloud runs sandboxes and cloud workspaces for you, with $3 of free credit to start. See [Gitterm Cloud](/docs/cloud/overview) and [pricing](/pricing).
- **On your own Gitterm server:** an admin adds InstaBox once, and every user can pick it. See [InstaBox on a self-hosted server](/docs/self-hosting/providers#instabox).

## Related

- [Sandbox setup](/docs/sandboxes/setup)
- [Compare providers](/docs/sandboxes/providers)
- [CLI reference](/docs/reference/cli#sandboxes)
- [SDK reference](/docs/reference/sdk)
