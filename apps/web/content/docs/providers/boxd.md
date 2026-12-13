---
title: boxd sandboxes for coding agents
nav: boxd
description: Give OpenCode, Pi, Codex and Claude Code remote boxd sandboxes with your own boxd API key. Set it up with the gitterm CLI, a config file or the SDK; boxd bills you directly.
---

[boxd](https://boxd.sh) runs isolated KVM microVMs. Use your own boxd account to give OpenCode, Pi, Codex and Claude Code remote sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine. You can also run cloud workspaces on it from the SDK. boxd bills you directly, and you don't need a Gitterm account.

## At a glance

| What                | boxd                                                                  |
| ------------------- | --------------------------------------------------------------------- |
| Sandboxes           | Yes, with your own key                                                |
| Cloud workspaces    | With the SDK's direct mode                                            |
| Default image       | boxd's Ubuntu 24.04 VM                                                |
| Previews            | Private or public, chosen when the sandbox is created                 |
| Setup snapshots     | Yes                                                                   |
| Abandoned sandbox   | boxd deletes it at its lifetime                                       |
| Longest lifetime    | 24 hours                                                              |
| Regions             | Frankfurt (`fra`) and New York (`nyc`), or a self-hosted boxd cluster |
| CLI login supported | No                                                                    |

## Get a boxd API key

1. Sign in to the [boxd console](https://app.boxd.sh) and open the [API keys](https://app.boxd.sh/keys) page.
2. Create a key and copy it. It starts with `bxd_` and is shown only once.

   With boxd's CLI, `boxd auth keys create gitterm` does the same and prints the key. Keep the default member kind (`--kind member`): private previews need a member key, and an org key (`--kind org`) only reaches the org's shared machines.

3. Put it in an environment variable where your agent starts:

   ```sh
   export BOXD_API_KEY=bxd_...
   ```

Each key belongs to one boxd organization. Machines are created and billed there.

## Use it from your agent

This gives OpenCode, Pi, Codex or Claude Code remote boxd sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine.

1. Set up your agents, if you haven't:

   ```sh
   npx @gitterm/cli@latest setup
   ```

2. Choose boxd:

   ```sh
   gitterm sandbox setup
   ```

   Pick **boxd**. Paste the key (saved in a file only you can read) or name the variable that holds it, such as `BOXD_API_KEY`.

   You should see `Sandboxes run on boxd, charged to your boxd account (no Gitterm account or credits used).` and where the settings were saved.

3. Restart your agent and ask it `Which sandbox account are you using?`. In a terminal, `gitterm sandbox account` shows the same.

### Settings by hand

The settings are the same for every agent; only where they go differs. For Pi, Codex, Claude Code and the CLI, `~/.config/gitterm/sandbox.json`:

```json
{ "provider": "boxd", "apiKey": "{env:BOXD_API_KEY}" }
```

For OpenCode, the same object under `sandbox` in the `@gitterm/opencode` plugin options:

```jsonc
{
  "plugins": [
    {
      "package": "@gitterm/opencode",
      "options": { "sandbox": { "provider": "boxd", "apiKey": "{env:BOXD_API_KEY}" } },
    },
  ],
}
```

`apiKey` takes `{env:VAR}` or `{file:path}`. A literal key in `sandbox.json` is refused.

For a 4 vCPU machine in New York:

```json
{ "provider": "boxd", "apiKey": "{env:BOXD_API_KEY}", "region": "nyc", "vcpu": 4 }
```

### Account fields

| Field      | Required | Default                   | What it does                                                                             |
| ---------- | -------- | ------------------------- | ---------------------------------------------------------------------------------------- |
| `provider` | Yes      | None                      | `boxd`                                                                                   |
| `apiKey`   | Yes      | None                      | Your boxd API key, as `{env:VAR}` or `{file:path}`                                       |
| `region`   | No       | The cluster's home region | A boxd region, such as `fra` or `nyc`                                                    |
| `org`      | No       | The key's organization    | Organization slug, name or id                                                            |
| `baseURL`  | No       | boxd's hosted API         | Your cluster's endpoint, for self-hosted boxd                                            |
| `image`    | No       | Ubuntu 24.04              | A boxd image name                                                                        |
| `snapshot` | No       | None                      | A named boxd snapshot every sandbox starts from. The agent then doesn't manage snapshots |
| `vcpu`     | No       | `2`                       | Size class: `1`, `2`, `4` or `8`. boxd gives 4 GB of memory per vCPU                     |
| `memory`   | No       | `"8G"`                    | Size class by memory: `"4G"`, `"8G"`, `"16G"` or `"32G"`                                 |

A sandbox started from a snapshot keeps the snapshot's size, so `vcpu` and `memory` don't apply then.

Settings that apply to every account, such as `limits`, `snapshots` and `publicPreviews`, are in [Sandbox options](/docs/reference/opencode-plugin#sandbox-options).

## Use it from the SDK

### Sandboxes

`@gitterm/sdk/sandbox` creates boxd sandboxes from your own code, with no agent inside:

```ts
import {
  captureSource,
  createSandboxBackend,
  createSandboxClient,
  resolveSandboxAccount,
} from "@gitterm/sdk/sandbox";

const account = await resolveSandboxAccount({ provider: "boxd", apiKey: "{env:BOXD_API_KEY}" });
const sandboxes = createSandboxClient({ backend: createSandboxBackend(account) });

const sandbox = await sandboxes.create({ name: "ci", lifetimeMinutes: 30 });
await sandboxes.sync(sandbox, await captureSource(process.cwd()));
const job = await sandboxes.exec(sandbox, { command: "npm test", waitMs: 300_000 });
console.log(job.state.status, job.log.text);
await sandboxes.destroy(sandbox);
```

### Cloud workspaces without a Gitterm server

`@gitterm/sdk/direct` runs OpenCode workspaces on your boxd account. Your app keeps the state and cleans up. A paused workspace hibernates and keeps its memory and processes. The agent URL is a public boxd proxy, protected by the workspace password.

```ts
import { createDirectGittermClient } from "@gitterm/sdk/direct";

const direct = createDirectGittermClient({
  provider: { type: "boxd", apiKey: process.env.BOXD_API_KEY!, region: "fra" },
});
```

| Field                  | Required | Default                      | What it does                                  |
| ---------------------- | -------- | ---------------------------- | --------------------------------------------- |
| `apiKey`               | Yes      | None                         | Your boxd API key, as the value               |
| `region`               | No       | The cluster's home region    | Such as `fra` or `nyc`                        |
| `org`                  | No       | The key's organization       | Organization slug, name or id                 |
| `baseURL`              | No       | boxd's hosted API            | Your cluster's endpoint, for self-hosted boxd |
| `image`                | No       | Ubuntu 24.04                 | A boxd image name                             |
| `snapshot`             | No       | None                         | A named snapshot every workspace starts from  |
| `vcpu`, `memory`       | No       | `2`, `"8G"`                  | Size class, as in the account fields above    |
| `runtimeSetupCommands` | No       | Installs OpenCode with `npm` | Commands to run before the agent starts       |
| `timeoutMs`            | No       | 1 hour                       | How long a short-lived workspace lives        |

See [Direct provider mode](/docs/reference/sdk#direct-provider-mode).

## Things to know

- Each sandbox is an isolated microVM with SSH turned off. It gets no boxd credentials and can't reach your other machines.
- Previews use boxd's subdomain proxies (`p<port>.<machine>.boxd.sh`). A private preview needs a short-lived `bxdm_` machine token in `Authorization: Bearer`, which Gitterm's local proxy adds. Minting one needs a member key. Public previews work with any key. With a managed account, Gitterm serves the preview, so a private one opens in your browser when you're signed in. See [Previews by provider](/docs/sandboxes/jobs-and-previews#previews-by-provider).
- A managed sandbox or workspace hibernates when it pauses: memory goes to disk, and you pay only for disk while it sleeps. It wakes with its processes still running.
- Direct sandboxes are never paused. boxd deletes them at their lifetime.
- [Setup snapshots](/docs/sandboxes/setup#setup-snapshots) work with your own key and on a server. Saving one pauses the sandbox briefly. A snapshot lives in one region.

## Other ways to use boxd

- **Without a boxd account:** Gitterm Cloud runs sandboxes and cloud workspaces for you, with $3 of free credit to start. See [Gitterm Cloud](/docs/cloud/overview) and [pricing](/pricing).
- **On your own Gitterm server:** an admin adds boxd once, and every user can pick it. See [boxd on a self-hosted server](/docs/self-hosting/providers#boxd).

## Related

- [Sandbox setup](/docs/sandboxes/setup)
- [Compare providers](/docs/sandboxes/providers)
- [CLI reference](/docs/reference/cli#sandboxes)
- [SDK reference](/docs/reference/sdk)
