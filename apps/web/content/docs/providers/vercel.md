---
title: Vercel sandboxes for coding agents
nav: Vercel
description: Give OpenCode, Pi, Codex and Claude Code remote Vercel sandboxes with your own Vercel access token. Set it up with the gitterm CLI, a config file or the SDK; Vercel bills you directly.
---

[Vercel Sandbox](https://vercel.com/docs/vercel-sandbox) runs isolated microVMs inside a Vercel project. Use your own Vercel account to give OpenCode, Pi, Codex and Claude Code remote sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine. You can also run cloud workspaces on it from the SDK. Vercel bills you directly, and you don't need a Gitterm account.

## At a glance

| What                | Vercel                                                 |
| ------------------- | ------------------------------------------------------ |
| Sandboxes           | Yes, with your own key                                 |
| Cloud workspaces    | With the SDK's direct mode                             |
| Default image       | Vercel's `node24` runtime                              |
| Previews            | Always public                                          |
| Setup snapshots     | Yes. Saving one ends the sandbox it was saved from     |
| Abandoned sandbox   | Vercel stops it at its lifetime and discards its files |
| Longest lifetime    | 5 hours                                                |
| CLI login supported | No                                                     |

## Get a Vercel token, team ID and project ID

A Vercel sandbox always belongs to a project in a team, so Gitterm needs three values.

1. Create an access token on the [Account Tokens page](https://vercel.com/account/tokens) with access to the team you'll use. Copy it: Vercel shows it once.
2. Find the **Team ID** (it starts with `team_`): open the team's **Settings**, then **General**.
3. Find the **Project ID** (it starts with `prj_`): open the project, then **Settings**, then **General**. Any project in the team works; sandboxes are listed under it in Vercel.
4. Put the token in an environment variable where your agent starts:

   ```sh
   export VERCEL_TOKEN=...
   ```

Gitterm can't use a Vercel CLI login: set the token, team ID and project ID.

## Use it from your agent

This gives OpenCode, Pi, Codex or Claude Code remote Vercel sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine.

1. Set up your agents, if you haven't:

   ```sh
   npx @gitterm/cli@latest setup
   ```

2. Choose Vercel:

   ```sh
   gitterm sandbox setup
   ```

   Pick **Vercel**. Paste the token (saved in a file only you can read) or name the variable that holds it, such as `VERCEL_TOKEN`. Then enter the team ID (`team_…`) and project ID (`prj_…`).

   You should see `Sandboxes run on Vercel, charged to your Vercel account (no Gitterm account or credits used).` and where the settings were saved.

3. Restart your agent and ask it `Which sandbox account are you using?`. In a terminal, `gitterm sandbox account` shows the same.

### Settings by hand

The settings are the same for every agent; only where they go differs. For Pi, Codex, Claude Code and the CLI, `~/.config/gitterm/sandbox.json`:

```json
{
  "provider": "vercel",
  "apiKey": "{env:VERCEL_TOKEN}",
  "teamId": "team_...",
  "projectId": "prj_..."
}
```

For OpenCode, the same object under `sandbox` in the `@gitterm/opencode` plugin options:

```jsonc
{
  "plugins": [
    {
      "package": "@gitterm/opencode",
      "options": {
        "sandbox": {
          "provider": "vercel",
          "apiKey": "{env:VERCEL_TOKEN}",
          "teamId": "team_...",
          "projectId": "prj_...",
        },
      },
    },
  ],
}
```

`apiKey` takes `{env:VAR}` or `{file:path}`. A literal token in `sandbox.json` is refused.

Previews on Vercel are always public, so also turn on `publicPreviews` or approve public previews when the agent creates a sandbox. See [Things to know](#things-to-know).

### Account fields

| Field       | Required | Default  | What it does                                                                                   |
| ----------- | -------- | -------- | ---------------------------------------------------------------------------------------------- |
| `provider`  | Yes      | None     | `vercel`                                                                                       |
| `apiKey`    | Yes      | None     | Your Vercel access token, as `{env:VAR}` or `{file:path}`                                      |
| `teamId`    | Yes      | None     | The Vercel team ID, `team_…`                                                                   |
| `projectId` | Yes      | None     | The Vercel project ID, `prj_…`                                                                 |
| `runtime`   | No       | `node24` | `node26`, `node24`, `node22` or `python3.13`                                                   |
| `vcpus`     | No       | `2`      | vCPUs: 1, or an even number up to your Vercel plan's maximum. Each vCPU comes with 2 GB memory |
| `snapshot`  | No       | None     | A Vercel snapshot ID every sandbox starts from, instead of `runtime`                           |

Settings that apply to every account, such as `limits`, `snapshots` and `publicPreviews`, are in [Sandbox options](/docs/reference/opencode-plugin#sandbox-options).

## Use it from the SDK

### Sandboxes

`@gitterm/sdk/sandbox` creates Vercel sandboxes from your own code, with no agent inside:

```ts
import {
  captureSource,
  createSandboxBackend,
  createSandboxClient,
  resolveSandboxAccount,
} from "@gitterm/sdk/sandbox";

const account = await resolveSandboxAccount({
  provider: "vercel",
  apiKey: "{env:VERCEL_TOKEN}",
  teamId: "team_...",
  projectId: "prj_...",
});
const sandboxes = createSandboxClient({ backend: createSandboxBackend(account) });

const sandbox = await sandboxes.create({ name: "ci", lifetimeMinutes: 30 });
await sandboxes.sync(sandbox, await captureSource(process.cwd()));
const job = await sandboxes.exec(sandbox, { command: "npm test", waitMs: 300_000 });
console.log(job.state.status, job.log.text);
await sandboxes.destroy(sandbox);
```

### Cloud workspaces without a Gitterm server

`@gitterm/sdk/direct` runs OpenCode workspaces on your Vercel account. Your app keeps the state and cleans up.

```ts
import { createDirectGittermClient } from "@gitterm/sdk/direct";

const direct = createDirectGittermClient({
  provider: {
    type: "vercel",
    apiToken: process.env.VERCEL_TOKEN!,
    teamId: "team_...",
    projectId: "prj_...",
  },
});
```

| Field                  | Required | Default           | What it does                                                        |
| ---------------------- | -------- | ----------------- | ------------------------------------------------------------------- |
| `apiToken`             | Yes      | None              | Your Vercel access token, as the value                              |
| `teamId`               | Yes      | None              | The Vercel team ID                                                  |
| `projectId`            | Yes      | None              | The Vercel project ID                                               |
| `runtime`              | No       | `node24`          | `node26`, `node24`, `node22` or `python3.13`                        |
| `image`                | No       | None              | An image in Vercel Container Registry, used instead of `runtime`    |
| `vcpus`                | No       | `2`               | vCPUs. Each comes with 2 GB memory                                  |
| `runtimeSetupCommands` | No       | Installs OpenCode | Commands run when the sandbox starts. With `image`, none by default |
| `timeoutMs`            | No       | 10 minutes        | How long the sandbox runs before Vercel stops it. At most 5 hours   |

The token field is `apiToken` here, not `apiKey`. Without `image`, OpenCode is installed each time a workspace is created, so the first start is slower. A stopped workspace keeps its files and resumes with OpenCode already installed.

See [Direct provider mode](/docs/reference/sdk#direct-provider-mode).

## Things to know

- Previews are always public URLs. Anyone with the URL can open the port. Create the sandbox with public previews, approved when the agent asks or by the `publicPreviews` option, or `sandbox_preview` fails. Don't use Vercel for services without their own login. See [Previews by provider](/docs/sandboxes/jobs-and-previews#previews-by-provider).
- A sandbox can expose up to 15 ports. After a paused sandbox resumes, its preview URLs change.
- Gitterm caps a Vercel sandbox's lifetime at 5 hours. Vercel's own plan limits also apply: on the Hobby plan a session lasts at most 45 minutes and uses at most 4 vCPUs. See [Vercel Sandbox pricing and quotas](https://vercel.com/docs/vercel-sandbox/pricing).
- A direct sandbox is stopped at its lifetime and its files are discarded.
- [Setup snapshots](/docs/sandboxes/setup#setup-snapshots) work with your own token and on a server. Saving one ends the sandbox it was saved from.
- A Vercel sandbox allows five tags, so the purpose and session labels may be dropped.
- Workspaces on Vercel don't offer SSH editor access.

## Other ways to use Vercel

- **Without a Vercel account:** Gitterm Cloud runs sandboxes and cloud workspaces for you, with $3 of free credit to start. See [Gitterm Cloud](/docs/cloud/overview) and [pricing](/pricing).
- **On your own Gitterm server:** an admin adds Vercel once, and every user can pick it. See [Vercel on a self-hosted server](/docs/self-hosting/providers#vercel).

## Related

- [Sandbox setup](/docs/sandboxes/setup)
- [Compare providers](/docs/sandboxes/providers)
- [CLI reference](/docs/reference/cli#sandboxes)
- [SDK reference](/docs/reference/sdk)
