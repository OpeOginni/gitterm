---
title: Modal sandboxes for coding agents
nav: Modal
description: Give OpenCode, Pi, Codex and Claude Code remote Modal sandboxes with your own Modal token. Set it up with the gitterm CLI, a config file or the SDK; Modal bills you directly.
---

[Modal](https://modal.com) runs cloud sandboxes from any public registry image, with GPUs and Windows. Use your own Modal account to give OpenCode, Pi, Codex and Claude Code remote sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine. You can also run cloud workspaces on it from the SDK. Modal bills you directly, and you don't need a Gitterm account.

## At a glance

| What                | Modal                            |
| ------------------- | -------------------------------- |
| Sandboxes           | Yes, with your own key           |
| Cloud workspaces    | With the SDK's direct mode       |
| Default image       | `node:22-bookworm`               |
| Previews            | Always private                   |
| Setup snapshots     | Yes, except on Windows           |
| Abandoned sandbox   | Modal deletes it at its lifetime |
| Longest lifetime    | 24 hours                         |
| CLI login supported | No. Give the token id and secret |
| Specialty machines  | GPU, Windows Server 2025         |

## Get a Modal token

A Modal token has two parts: a token id (`ak-…`) and a token secret (`as-…`). Gitterm needs both.

1. Install Modal's CLI and run:

   ```sh
   modal token new
   ```

   It signs you in through the browser and saves the token in `~/.modal.toml` as `token_id` and `token_secret`.

2. Put the secret in an environment variable where your agent starts, and keep the id to hand:

   ```sh
   export MODAL_TOKEN_SECRET=as-...
   ```

Gitterm doesn't read `~/.modal.toml`, so give it the id and secret even if Modal's CLI is signed in.

## Use it from your agent

This gives OpenCode, Pi, Codex or Claude Code remote Modal sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine.

1. Set up your agents, if you haven't:

   ```sh
   npx @gitterm/cli@latest setup
   ```

2. Choose Modal:

   ```sh
   gitterm sandbox setup
   ```

   Pick **Modal**. Paste the token secret (saved in a file only you can read) or name the variable that holds it, such as `MODAL_TOKEN_SECRET`. Then enter the token id (`ak-…`).

   You should see `Sandboxes run on Modal, charged to your Modal account (no Gitterm account or credits used).` and where the settings were saved.

3. Restart your agent and ask it `Which sandbox account are you using?`. In a terminal, `gitterm sandbox account` shows the same.

### Settings by hand

The settings are the same for every agent; only where they go differs. For Pi, Codex, Claude Code and the CLI, `~/.config/gitterm/sandbox.json`:

```json
{ "provider": "modal", "tokenId": "ak-...", "apiKey": "{env:MODAL_TOKEN_SECRET}" }
```

For OpenCode, the same object under `sandbox` in the `@gitterm/opencode` plugin options:

```jsonc
{
  "plugins": [
    {
      "package": "@gitterm/opencode",
      "options": {
        "sandbox": {
          "provider": "modal",
          "tokenId": "ak-...",
          "apiKey": "{env:MODAL_TOKEN_SECRET}",
        },
      },
    },
  ],
}
```

`apiKey` takes `{env:VAR}` or `{file:path}`. A literal secret is refused. `tokenId` is not secret and is written as is.

For a GPU, add `"gpu": "L4"`. For Windows Server 2025, add `"windows": true`.

### Account fields

| Field         | Required | Default            | What it does                                                                        |
| ------------- | -------- | ------------------ | ----------------------------------------------------------------------------------- |
| `provider`    | Yes      | None               | `modal`                                                                             |
| `apiKey`      | Yes      | None               | Your Modal token secret, as `{env:VAR}` or `{file:path}`                            |
| `tokenId`     | Yes      | None               | Your Modal token id (`ak-…`)                                                        |
| `environment` | No       | Your default       | The Modal environment sandboxes run in                                              |
| `image`       | No       | `node:22-bookworm` | A public registry image sandboxes start from                                        |
| `snapshot`    | No       | None               | A Modal image id every sandbox starts from                                          |
| `cpu`         | No       | Grows as needed    | Physical CPU cores; 1 core is 2 vCPU                                                |
| `memoryMiB`   | No       | Grows as needed    | Memory in MiB                                                                       |
| `gpu`         | No       | None               | A GPU type, such as `L4` or `H100:2`                                                |
| `windows`     | No       | `false`            | `true` for Windows Server 2025. Can't be combined with `gpu`, `image` or `snapshot` |

Settings that apply to every account, such as `limits`, `snapshots` and `publicPreviews`, are in [Sandbox options](/docs/reference/opencode-plugin#sandbox-options).

## Use it from the SDK

### Sandboxes

`@gitterm/sdk/sandbox` creates Modal sandboxes from your own code, with no agent inside:

```ts
import {
  captureSource,
  createSandboxBackend,
  createSandboxClient,
  resolveSandboxAccount,
} from "@gitterm/sdk/sandbox";

const account = await resolveSandboxAccount({
  provider: "modal",
  tokenId: process.env.MODAL_TOKEN_ID!,
  apiKey: "{env:MODAL_TOKEN_SECRET}",
});
const sandboxes = createSandboxClient({ backend: createSandboxBackend(account) });

const sandbox = await sandboxes.create({ name: "ci", lifetimeMinutes: 30 });
await sandboxes.sync(sandbox, await captureSource(process.cwd()));
const job = await sandboxes.exec(sandbox, { command: "npm test", waitMs: 300_000 });
console.log(job.state.status, job.log.text);
await sandboxes.destroy(sandbox);
```

### Cloud workspaces without a Gitterm server

`@gitterm/sdk/direct` runs OpenCode workspaces on your Modal account. Your app keeps the state and cleans up. Modal can't pause, so a workspace runs until it is terminated or its lifetime ends.

```ts
import { createDirectGittermClient } from "@gitterm/sdk/direct";

const direct = createDirectGittermClient({
  provider: {
    type: "modal",
    tokenId: process.env.MODAL_TOKEN_ID!,
    tokenSecret: process.env.MODAL_TOKEN_SECRET!,
  },
});
```

| Field                  | Required | Default                         | What it does                                            |
| ---------------------- | -------- | ------------------------------- | ------------------------------------------------------- |
| `tokenId`              | Yes      | None                            | Your Modal token id                                     |
| `tokenSecret`          | Yes      | None                            | Your Modal token secret, as the value                   |
| `environment`          | No       | Your default                    | The Modal environment                                   |
| `image`                | No       | Gitterm's OpenCode server image | The image sandboxes start from                          |
| `cpu`, `memoryMiB`     | No       | Grows as needed                 | Physical CPU cores (1 core is 2 vCPU) and memory in MiB |
| `gpu`                  | No       | None                            | A GPU type, such as `L4` or `H100:2`                    |
| `timeoutMs`            | No       | 1 hour                          | How long the sandbox lives, at most 24 hours            |
| `runtimeSetupCommands` | No       | None                            | Commands run before the agent starts                    |

See [Direct provider mode](/docs/reference/sdk#direct-provider-mode).

## Things to know

- **Size and cost:** Modal charges for the CPU and memory you request or the sandbox uses, whichever is higher. Without `cpu` and `memoryMiB`, a sandbox requests almost nothing (0.125 cores, 128 MiB) and grows as needed, so it costs little while idle. A size you set is charged for the sandbox's whole life, even while idle.
- Modal deletes a sandbox at its lifetime. On a managed account, an idle sandbox is deleted instead of paused, and the agent creates a new one on its next use.
- Previews are always private, with your own token or on a server. They need a connect-token cookie, which Gitterm's local proxy adds, and they reach any port. `publicPreviews` has no effect. See [Previews by provider](/docs/sandboxes/jobs-and-previews#previews-by-provider).
- On Windows Server 2025, commands run in Bash through Cygwin, which Gitterm installs when the sandbox starts. `powershell.exe` works too. Windows can't use a GPU, another image or setup snapshots.
- [Setup snapshots](/docs/sandboxes/setup#setup-snapshots) save the sandbox's files as a Modal image. The sandbox keeps running, and the image stays in your account until deleted.
- Gitterm keeps its sandboxes in a Modal app named `gitterm-sandboxes`.
- When Modal has no capacity or quota left, creating a sandbox fails with that reason.

## Other ways to use Modal

- **Without a Modal account:** Gitterm Cloud runs sandboxes and cloud workspaces for you, with $3 of free credit to start. See [Gitterm Cloud](/docs/cloud/overview) and [pricing](/pricing).
- **On your own Gitterm server:** an admin adds Modal once, and every user can pick it. See [Modal on a self-hosted server](/docs/self-hosting/providers#modal).

## Related

- [Sandbox setup](/docs/sandboxes/setup)
- [Compare providers](/docs/sandboxes/providers)
- [CLI reference](/docs/reference/cli#sandboxes)
- [SDK reference](/docs/reference/sdk)
