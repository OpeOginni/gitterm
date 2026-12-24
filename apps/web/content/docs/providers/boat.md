---
title: Boat sandboxes for coding agents
nav: Boat
description: Give OpenCode, Pi, Codex and Claude Code remote Boat sandboxes with your own Boat API key. Set it up with the gitterm CLI, a config file or the SDK; Boat bills you directly.
---

[Boat](https://boat.dev) runs full Ubuntu virtual machines, billed per second. Use your own Boat account to give OpenCode, Pi, Codex and Claude Code remote sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine. You can also run cloud workspaces on it from the SDK. Boat bills you directly, and you don't need a Gitterm account.

## At a glance

| What                | Boat                                                                         |
| ------------------- | ---------------------------------------------------------------------------- |
| Sandboxes           | Yes, with your own key                                                       |
| Cloud workspaces    | With the SDK's direct mode                                                   |
| Default image       | Boat's Ubuntu base image. It can't be replaced                               |
| Machine sizes       | `small`, `default`, `large` and `xlarge`                                     |
| Previews            | Always private with your own key. Private or public through a Gitterm server |
| Setup snapshots     | Yes                                                                          |
| Abandoned sandbox   | Boat stops and archives it at its lifetime; storage is kept until destroyed  |
| Longest lifetime    | 24 hours                                                                     |
| CLI login supported | No                                                                           |

## Get a Boat API key

1. Create a key in the Boat dashboard, or with Boat's CLI:

   ```sh
   boat api-key create gitterm --preset ci --ttl 90d
   ```

   The `ci` preset can create, use and delete sandboxes. For [setup snapshots](/docs/sandboxes/setup#setup-snapshots), the key also needs `snapshot.read` and `snapshot.write`. See Boat's [API keys](https://docs.boat.dev/api-keys) page.

2. Copy the key. It starts with `boat_`, and Boat shows it once.
3. Put it in an environment variable where your agent starts:

   ```sh
   export BOAT_API_KEY=boat_...
   ```

Every Boat key expires, after at most 365 days. Replace it before then. Gitterm can't use a Boat CLI login.

## Use it from your agent

This gives OpenCode, Pi, Codex or Claude Code remote Boat sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine.

1. Set up your agents, if you haven't:

   ```sh
   npx @gitterm/cli@latest setup
   ```

2. Choose Boat:

   ```sh
   gitterm sandbox setup
   ```

   Pick **Boat**. Paste the key (saved in a file only you can read) or name the variable that holds it, such as `BOAT_API_KEY`.

   You should see `Sandboxes run on Boat, charged to your Boat account (no Gitterm account or credits used).` and where the settings were saved.

3. Restart your agent and ask it `Which sandbox account are you using?`. In a terminal, `gitterm sandbox account` shows the same.

### Settings by hand

The settings are the same for every agent; only where they go differs. For Pi, Codex, Claude Code and the CLI, `~/.config/gitterm/sandbox.json`:

```json
{ "provider": "boat", "apiKey": "{env:BOAT_API_KEY}" }
```

For OpenCode, the same object under `sandbox` in the `@gitterm/opencode` plugin options:

```jsonc
{
  "plugins": [
    {
      "package": "@gitterm/opencode",
      "options": { "sandbox": { "provider": "boat", "apiKey": "{env:BOAT_API_KEY}" } },
    },
  ],
}
```

`apiKey` takes `{env:VAR}` or `{file:path}`. A literal key in `sandbox.json` is refused.

### Account fields

| Field      | Required | Default   | What it does                                                                                      |
| ---------- | -------- | --------- | ------------------------------------------------------------------------------------------------- |
| `provider` | Yes      | None      | `boat`                                                                                            |
| `apiKey`   | Yes      | None      | Your Boat API key, as `{env:VAR}` or `{file:path}`                                                |
| `size`     | No       | `default` | `small` (2 vCPU), `default` (4 vCPU), `large` (8 vCPU) or `xlarge` (16 vCPU)                      |
| `snapshot` | No       | None      | A named Boat snapshot every sandbox starts from, at the size it was saved at unless `size` is set |

Settings that apply to every account, such as `limits`, `snapshots` and `publicPreviews`, are in [Sandbox options](/docs/reference/opencode-plugin#sandbox-options).

## Use it from the SDK

### Sandboxes

`@gitterm/sdk/sandbox` creates Boat sandboxes from your own code, with no agent inside:

```ts
import {
  captureSource,
  createSandboxBackend,
  createSandboxClient,
  resolveSandboxAccount,
} from "@gitterm/sdk/sandbox";

const account = await resolveSandboxAccount({ provider: "boat", apiKey: "{env:BOAT_API_KEY}" });
const sandboxes = createSandboxClient({ backend: createSandboxBackend(account) });

const sandbox = await sandboxes.create({ name: "ci", lifetimeMinutes: 30 });
await sandboxes.sync(sandbox, await captureSource(process.cwd()));
const job = await sandboxes.exec(sandbox, { command: "npm test", waitMs: 300_000 });
console.log(job.state.status, job.log.text);
await sandboxes.destroy(sandbox);
```

### Cloud workspaces without a Gitterm server

`@gitterm/sdk/direct` runs OpenCode workspaces on your Boat account. Your app keeps the state and cleans up.

```ts
import { createDirectGittermClient } from "@gitterm/sdk/direct";

const direct = createDirectGittermClient({
  provider: { type: "boat", apiKey: process.env.BOAT_API_KEY!, size: "default" },
});
```

| Field                  | Required | Default           | What it does                                                                            |
| ---------------------- | -------- | ----------------- | --------------------------------------------------------------------------------------- |
| `apiKey`               | Yes      | None              | Your Boat API key, as the value                                                         |
| `size`                 | No       | `default`         | `small`, `default`, `large` or `xlarge`                                                 |
| `runtimeSetupCommands` | No       | Installs OpenCode | Commands run when the box starts, before the agent                                      |
| `timeoutMs`            | No       | 10 minutes        | How long the box lives before Boat stops and archives it. `null` for 24 hours, the most |

See [Direct provider mode](/docs/reference/sdk#direct-provider-mode).

## Things to know

- The base image can't be replaced. It includes coding agent CLIs (`claude`, `codex`, `opencode`). Gitterm never starts them and gives them no credentials.
- At its lifetime a sandbox is stopped and archived, not deleted, and its storage remains until you destroy it. With your own key, find leftovers with `sandbox_list` and destroy them with `sandbox_destroy`.
- Boat keeps a stopped box's disk for at least 14 days. A sandbox or workspace paused longer than that may not resume.
- Previews are always private with your own key: they need a `_port_auth` cookie, which Gitterm's local proxy adds. With a managed account, Gitterm serves the preview, so it can be private or public. See [Previews by provider](/docs/sandboxes/jobs-and-previews#previews-by-provider).
- Boat has no labels, so the owning account is kept as a hash in the sandbox name. Don't rename Gitterm's sandboxes.
- Your Boat plan limits what you can use: `large` needs Boat's $100 plan or higher, `xlarge` the $250 plan, and saved snapshots and webhooks need higher plans too. See [Boat pricing](https://docs.boat.dev/pricing).
- [Setup snapshots](/docs/sandboxes/setup#setup-snapshots) work with your own key and on a server.
- Workspaces on Boat don't offer SSH editor access.

## Other ways to use Boat

- **Without a Boat account:** Gitterm Cloud runs sandboxes and cloud workspaces for you, with $3 of free credit to start. See [Gitterm Cloud](/docs/cloud/overview) and [pricing](/pricing).
- **On your own Gitterm server:** an admin adds Boat once, and every user can pick it. See [Boat on a self-hosted server](/docs/self-hosting/providers#boat).

## Related

- [Sandbox setup](/docs/sandboxes/setup)
- [Compare providers](/docs/sandboxes/providers)
- [CLI reference](/docs/reference/cli#sandboxes)
- [SDK reference](/docs/reference/sdk)
