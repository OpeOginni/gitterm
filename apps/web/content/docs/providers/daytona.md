---
title: Daytona sandboxes for coding agents
nav: Daytona
description: Give OpenCode, Pi, Codex and Claude Code remote Daytona sandboxes with your own Daytona API key. Set it up with the gitterm CLI, a config file or the SDK; Daytona bills you directly.
---

[Daytona](https://www.daytona.io) runs isolated cloud sandboxes, including macOS, Windows and GPU machines. Use your own Daytona account to give OpenCode, Pi, Codex and Claude Code remote sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine. You can also run cloud workspaces on it from the SDK. Daytona bills you directly, and you don't need a Gitterm account.

## At a glance

| What                | Daytona                                                   |
| ------------------- | --------------------------------------------------------- |
| Sandboxes           | Yes, with your own key                                    |
| Cloud workspaces    | With the SDK's direct mode                                |
| Default image       | `node:22-bookworm-slim`                                   |
| Previews            | Private or public, chosen when the sandbox is created     |
| Setup snapshots     | Yes, except on Windows, GPU and macOS machines            |
| Abandoned sandbox   | Daytona deletes it at its lifetime, even while it is busy |
| Longest lifetime    | 24 hours                                                  |
| Specialty machines  | macOS (M4), Windows and GPU                               |
| CLI login supported | Yes, `daytona login --api-key`                            |

## Get a Daytona API key

1. Sign in to Daytona and open the [API keys page](https://app.daytona.io/dashboard/keys) of your dashboard.
2. Choose **Create Key**, give it a name and an expiration date, and select permissions. Gitterm creates and deletes sandboxes, and with [setup snapshots](/docs/sandboxes/setup#setup-snapshots) it saves and deletes snapshots. If you're not sure, select every sandbox and snapshot permission.
3. Copy the key.
4. Put it in an environment variable where your agent starts:

   ```sh
   export DAYTONA_API_KEY=...
   ```

If you already use Daytona's CLI, `daytona login --api-key` is enough: Gitterm can use the API key of the CLI's active profile, and you can leave `apiKey` out. A browser login (`daytona login` without `--api-key`) saves no key, so it won't work.

## Use it from your agent

This gives OpenCode, Pi, Codex or Claude Code remote Daytona sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine.

1. Set up your agents, if you haven't:

   ```sh
   npx @gitterm/cli@latest setup
   ```

2. Choose Daytona:

   ```sh
   gitterm sandbox setup
   ```

   Pick **Daytona**. If it finds a `daytona login --api-key`, it offers to use it. Otherwise paste the key (saved in a file only you can read) or name the variable that holds it, such as `DAYTONA_API_KEY`.

   You should see `Sandboxes run on Daytona, charged to your Daytona account (no Gitterm account or credits used).` and where the settings were saved.

3. Restart your agent and ask it `Which sandbox account are you using?`. In a terminal, `gitterm sandbox account` shows the same.

### Settings by hand

The settings are the same for every agent; only where they go differs. For Pi, Codex, Claude Code and the CLI, `~/.config/gitterm/sandbox.json`:

```json
{ "provider": "daytona", "apiKey": "{env:DAYTONA_API_KEY}" }
```

For OpenCode, the same object under `sandbox` in the `@gitterm/opencode` plugin options:

```jsonc
{
  "plugins": [
    {
      "package": "@gitterm/opencode",
      "options": { "sandbox": { "provider": "daytona", "apiKey": "{env:DAYTONA_API_KEY}" } },
    },
  ],
}
```

`apiKey` takes `{env:VAR}` or `{file:path}`. A literal key in `sandbox.json` is refused.

For a specialty machine, add one of `macModel`, `windows` or `gpu`:

```json
{ "provider": "daytona", "apiKey": "{env:DAYTONA_API_KEY}", "windows": "windows-small" }
```

### Account fields

| Field       | Required                                 | Default                           | What it does                                                                                                                            |
| ----------- | ---------------------------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`  | Yes                                      | None                              | `daytona`                                                                                                                               |
| `apiKey`    | No, if you ran `daytona login --api-key` | The Daytona CLI login             | Your Daytona API key, as `{env:VAR}` or `{file:path}`                                                                                   |
| `target`    | No                                       | Daytona's default                 | Region: `us` or `eu`                                                                                                                    |
| `snapshot`  | No                                       | None                              | A Daytona snapshot every sandbox starts from, instead of the default image. It carries its own size                                     |
| `resources` | No                                       | 4 vCPU, 8 GiB memory, 10 GiB disk | `{ "cpu": 2, "memory": 4, "disk": 10 }`: vCPUs, and GiB of memory and disk. A part you leave out keeps its default. Not with `snapshot` |
| `macModel`  | No                                       | None                              | macOS on your Daytona Mac reservation: `m4-10c-16g`, `m4pro-12c-24g` or `m4pro-12c-48g`                                                 |
| `windows`   | No                                       | None                              | Windows: `windows-small`, `windows-medium` or `windows-large`                                                                           |
| `gpu`       | No                                       | None                              | A Daytona GPU type, such as `H100`                                                                                                      |

Set at most one of `snapshot`, `macModel`, `windows` and `gpu`. Settings that apply to every account, such as `limits`, `snapshots` and `publicPreviews`, are in [Sandbox options](/docs/reference/opencode-plugin#sandbox-options).

## Use it from the SDK

### Sandboxes

`@gitterm/sdk/sandbox` creates Daytona sandboxes from your own code, with no agent inside:

```ts
import {
  captureSource,
  createSandboxBackend,
  createSandboxClient,
  resolveSandboxAccount,
} from "@gitterm/sdk/sandbox";

const account = await resolveSandboxAccount({
  provider: "daytona",
  apiKey: "{env:DAYTONA_API_KEY}",
});
const sandboxes = createSandboxClient({ backend: createSandboxBackend(account) });

const sandbox = await sandboxes.create({ name: "ci", lifetimeMinutes: 30 });
await sandboxes.sync(sandbox, await captureSource(process.cwd()));
const job = await sandboxes.exec(sandbox, { command: "npm test", waitMs: 300_000 });
console.log(job.state.status, job.log.text);
await sandboxes.destroy(sandbox);
```

### Cloud workspaces without a Gitterm server

`@gitterm/sdk/direct` runs OpenCode workspaces on your Daytona account. Your app keeps the state and cleans up.

```ts
import { createDirectGittermClient } from "@gitterm/sdk/direct";

const direct = createDirectGittermClient({
  provider: { type: "daytona", apiKey: process.env.DAYTONA_API_KEY!, target: "us" },
});
```

| Field                   | Required | Default                                         | What it does                                                        |
| ----------------------- | -------- | ----------------------------------------------- | ------------------------------------------------------------------- |
| `apiKey`                | Yes      | None                                            | Your Daytona API key, as the value                                  |
| `target`                | No       | Daytona's default                               | Region: `us` or `eu`                                                |
| `image`                 | No       | Gitterm's `opeoginni/gitterm-opencode-server:1` | The image the workspace runs. A floating tag is pinned to a digest  |
| `cpu`, `memory`, `disk` | No       | Daytona's default, with a 10 GiB disk           | vCPUs, and GiB of memory and disk                                   |
| `macModel`              | No       | None                                            | macOS on your Mac reservation. OpenCode is installed when it starts |
| `windows`               | No       | None                                            | `windows-small`, `windows-medium` or `windows-large`. Same as above |

`macModel` and `windows` can't be combined with `image`, `cpu`, `memory` or `disk`. A Daytona workspace stops after 15 idle minutes, Daytona's default auto-stop, and keeps its files. An ephemeral one is deleted 15 minutes after it starts. This can't be changed.

See [Direct provider mode](/docs/reference/sdk#direct-provider-mode).

## Things to know

- Daytona deletes a direct sandbox when its lifetime ends, even while a command is running.
- Daytona's Tier 1 has 10 GiB of memory and 30 GiB of disk for all sandboxes together, and stopped ones still count toward the disk. The default size fits one running sandbox and three in total. To run more, set a smaller `resources`, such as `{ "cpu": 2, "memory": 4, "disk": 5 }`.
- Previews can be private (they need an access header, which Gitterm's local proxy adds) or public. Choose when the sandbox is created. With a managed account, Gitterm serves the preview, so a private one opens in your browser when you're signed in. See [Previews by provider](/docs/sandboxes/jobs-and-previews#previews-by-provider).
- On Daytona Tier 1 and 2 organizations, sandboxes can reach only Daytona's [essential services](https://www.daytona.io/docs/en/network-limits/). This applies to your own key too.
- **macOS** needs an active Daytona Mac reservation with a free slot. Gitterm never buys one. The project lives in `/Users/Shared/gitterm`. macOS uses Daytona's v2 API: on a self-hosted Daytona, set `DAYTONA_V2_API_URL`.
- **Windows** needs Windows access on Daytona Tier 3 or higher. Commands run in Bash through Cygwin; `powershell.exe` and Windows programs work too. No setup snapshots.
- **GPU** sandboxes can't pause or save snapshots, and are deleted at their lifetime.
- On a managed account, `gitterm sandbox account` lists the machines you can pick. See [Machines](/docs/sandboxes/providers#machines).
- [Setup snapshots](/docs/sandboxes/setup#setup-snapshots) work with your own key and on a server, on Linux machines.
- Workspaces on Daytona don't offer SSH editor access.

## Other ways to use Daytona

- **Without a Daytona account:** Gitterm Cloud runs sandboxes and cloud workspaces for you, with $3 of free credit to start. See [Gitterm Cloud](/docs/cloud/overview) and [pricing](/pricing).
- **On your own Gitterm server:** an admin adds Daytona once, and every user can pick it. See [Daytona on a self-hosted server](/docs/self-hosting/providers#daytona).

## Related

- [Sandbox setup](/docs/sandboxes/setup)
- [Compare providers](/docs/sandboxes/providers)
- [CLI reference](/docs/reference/cli#sandboxes)
- [SDK reference](/docs/reference/sdk)
