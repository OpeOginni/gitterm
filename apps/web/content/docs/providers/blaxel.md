---
title: Blaxel sandboxes for coding agents
nav: Blaxel
description: Give OpenCode, Pi, Codex and Claude Code remote Blaxel sandboxes with your own Blaxel API key. Set it up with the gitterm CLI, a config file or the SDK; Blaxel bills you directly.
---

[Blaxel](https://blaxel.ai) runs cloud sandboxes that go to standby when idle and wake on the next request. Use your own Blaxel account to give OpenCode, Pi, Codex and Claude Code remote sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine. You can also run cloud workspaces on it from the SDK. Blaxel bills you directly, and you don't need a Gitterm account.

## At a glance

| What                | Blaxel                                |
| ------------------- | ------------------------------------- |
| Sandboxes           | Yes, with your own key                |
| Cloud workspaces    | With the SDK's direct mode            |
| Default image       | `blaxel/ts-app:latest` (Node 22)      |
| Previews            | Always private with your own key      |
| Setup snapshots     | No                                    |
| Abandoned sandbox   | Blaxel deletes it at its lifetime     |
| Longest lifetime    | 24 hours                              |
| CLI login supported | No. Give the workspace and an API key |

## Get a Blaxel API key

1. Sign in to the [Blaxel console](https://app.blaxel.ai) and note your workspace name.
2. Open **Profile → Security** and create an API key. For a key that isn't tied to one person, create it on a [service account](https://docs.blaxel.ai/Security/Service-accounts) in the workspace instead.
3. Put it in an environment variable where your agent starts:

   ```sh
   export BL_API_KEY=...
   ```

A personal key works in every workspace you belong to; a service account's key works only in its own. Gitterm doesn't read the Blaxel CLI's login.

## Use it from your agent

This gives OpenCode, Pi, Codex or Claude Code remote Blaxel sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine.

1. Set up your agents, if you haven't:

   ```sh
   npx @gitterm/cli@latest setup
   ```

2. Choose Blaxel:

   ```sh
   gitterm sandbox setup
   ```

   Pick **Blaxel**. Paste the key (saved in a file only you can read) or name the variable that holds it, such as `BL_API_KEY`. Then enter your Blaxel workspace.

   You should see `Sandboxes run on Blaxel, charged to your Blaxel account (no Gitterm account or credits used).` and where the settings were saved.

3. Restart your agent and ask it `Which sandbox account are you using?`. In a terminal, `gitterm sandbox account` shows the same.

### Settings by hand

The settings are the same for every agent; only where they go differs. For Pi, Codex, Claude Code and the CLI, `~/.config/gitterm/sandbox.json`:

```json
{ "provider": "blaxel", "workspace": "my-workspace", "apiKey": "{env:BL_API_KEY}" }
```

For OpenCode, the same object under `sandbox` in the `@gitterm/opencode` plugin options:

```jsonc
{
  "plugins": [
    {
      "package": "@gitterm/opencode",
      "options": {
        "sandbox": {
          "provider": "blaxel",
          "workspace": "my-workspace",
          "apiKey": "{env:BL_API_KEY}",
        },
      },
    },
  ],
}
```

`apiKey` takes `{env:VAR}` or `{file:path}`. A literal key in `sandbox.json` is refused.

### Account fields

| Field       | Required | Default                | What it does                                                           |
| ----------- | -------- | ---------------------- | ---------------------------------------------------------------------- |
| `provider`  | Yes      | None                   | `blaxel`                                                               |
| `apiKey`    | Yes      | None                   | Your Blaxel API key, as `{env:VAR}` or `{file:path}`                   |
| `workspace` | Yes      | None                   | The Blaxel workspace the key belongs to                                |
| `image`     | No       | `blaxel/ts-app:latest` | A Blaxel image or template. Plain registry images don't boot           |
| `memory`    | No       | `4096`                 | Memory in MB. Blaxel gives one vCPU per 2 GB, so the default is 2 vCPU |
| `region`    | No       | Blaxel picks           | Such as `us-pdx-1` or `eu-fra-1`                                       |

Settings that apply to every account, such as `limits`, `snapshots` and `publicPreviews`, are in [Sandbox options](/docs/reference/opencode-plugin#sandbox-options).

## Use it from the SDK

### Sandboxes

`@gitterm/sdk/sandbox` creates Blaxel sandboxes from your own code, with no agent inside:

```ts
import {
  captureSource,
  createSandboxBackend,
  createSandboxClient,
  resolveSandboxAccount,
} from "@gitterm/sdk/sandbox";

const account = await resolveSandboxAccount({
  provider: "blaxel",
  workspace: "my-workspace",
  apiKey: "{env:BL_API_KEY}",
});
const sandboxes = createSandboxClient({ backend: createSandboxBackend(account) });

const sandbox = await sandboxes.create({ name: "ci", lifetimeMinutes: 30 });
await sandboxes.sync(sandbox, await captureSource(process.cwd()));
const job = await sandboxes.exec(sandbox, { command: "npm test", waitMs: 300_000 });
console.log(job.state.status, job.log.text);
await sandboxes.destroy(sandbox);
```

### Cloud workspaces without a Gitterm server

`@gitterm/sdk/direct` runs OpenCode workspaces on your Blaxel account. Your app keeps the state and cleans up.

```ts
import { createDirectGittermClient } from "@gitterm/sdk/direct";

const direct = createDirectGittermClient({
  provider: { type: "blaxel", workspace: "my-workspace", apiKey: process.env.BL_API_KEY! },
});
```

| Field                  | Required | Default                                | What it does                                          |
| ---------------------- | -------- | -------------------------------------- | ----------------------------------------------------- |
| `apiKey`               | Yes      | None                                   | Your Blaxel API key, as the value                     |
| `workspace`            | Yes      | None                                   | The Blaxel workspace the key belongs to               |
| `image`                | No       | `blaxel/ts-app:latest`                 | A Blaxel image or template                            |
| `memory`               | No       | `4096`                                 | Memory in MB; one vCPU per 2 GB                       |
| `region`               | No       | Blaxel picks                           | Such as `us-pdx-1` or `eu-fra-1`                      |
| `timeoutMs`            | No       | 1 hour                                 | How long the workspace lives before Blaxel deletes it |
| `runtimeSetupCommands` | No       | Installs git, if missing, and OpenCode | Commands run before the agent starts                  |

Blaxel boots only its own images, so OpenCode is installed when the workspace starts. If you set `runtimeSetupCommands`, they replace that install.

See [Direct provider mode](/docs/reference/sdk#direct-provider-mode).

## Things to know

- About 15 seconds after its last connection, a sandbox goes to standby by itself. It keeps memory and running processes and wakes on the next request. Standby doesn't extend its lifetime.
- Files are kept in memory and can take up to half of the sandbox's memory. Raise `memory` for a large checkout.
- Only Blaxel's own images and templates boot, not plain Docker Hub images.
- With your own key, previews are always private: they need the `X-Blaxel-Preview-Token` header, which Gitterm's local proxy adds. With a managed account, Gitterm serves the preview, so it can be private or public. See [Previews by provider](/docs/sandboxes/jobs-and-previews#previews-by-provider).
- One process can use only one Blaxel workspace and key, because Blaxel's SDK keeps one account per process. A second, different one is refused.
- [Setup snapshots](/docs/sandboxes/setup#setup-snapshots) are not available on Blaxel. Blaxel workspaces don't offer SSH editor access.

## Other ways to use Blaxel

- **Without a Blaxel account:** Gitterm Cloud runs sandboxes and cloud workspaces for you, with $3 of free credit to start. See [Gitterm Cloud](/docs/cloud/overview) and [pricing](/pricing).
- **On your own Gitterm server:** an admin adds Blaxel once, and every user can pick it. See [Blaxel on a self-hosted server](/docs/self-hosting/providers#blaxel).

## Related

- [Sandbox setup](/docs/sandboxes/setup)
- [Compare providers](/docs/sandboxes/providers)
- [CLI reference](/docs/reference/cli#sandboxes)
- [SDK reference](/docs/reference/sdk)
