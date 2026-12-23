---
title: Namespace sandboxes for coding agents
nav: Namespace
description: Give OpenCode, Pi, Codex and Claude Code remote Namespace sandboxes with your own Namespace token. Set it up with the gitterm CLI, a config file or the SDK; Namespace bills you directly.
---

[Namespace](https://namespace.so) runs cloud instances, including Linux ARM64 machines. Use your own Namespace account to give OpenCode, Pi, Codex and Claude Code remote sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine. You can also run cloud workspaces on it from the SDK. Namespace bills you directly, and you don't need a Gitterm account.

Namespace can't pause an instance, so a sandbox ends at its lifetime instead of pausing.

## At a glance

| What                | Namespace                                                                      |
| ------------------- | ------------------------------------------------------------------------------ |
| Sandboxes           | Yes, with your own key                                                         |
| Cloud workspaces    | With the SDK's direct mode                                                     |
| Default image       | `node:22-bookworm`                                                             |
| Previews            | Always public                                                                  |
| Setup snapshots     | No                                                                             |
| Abandoned sandbox   | Namespace destroys it at its lifetime                                          |
| Longest lifetime    | 24 hours. Namespace caps it at 3 to 24 hours, depending on your Namespace plan |
| Specialty machines  | Linux ARM64                                                                    |
| CLI login supported | No                                                                             |

## Get a Namespace token

Gitterm needs a revokable token that can create, get, list and destroy instances.

1. Install Namespace's `nsc` CLI and sign in to your Namespace workspace.
2. Create the token:

   ```sh
   nsc token create \
     --name gitterm \
     --grant '{"resource_type":"instance","resource_id":"*","actions":["create","get","list","destroy"]}' \
     --expires_in 30d \
     --output token
   ```

   It prints only the token. Without `--expires_in`, a token expires after 24 hours. The longest is 365 days. Creating a token needs a workspace admin; see [`nsc token create`](https://namespace.so/docs/reference/cli/token-create) for `--user` and the other options.

3. Put it in an environment variable where your agent starts:

   ```sh
   export NSC_TOKEN=...
   ```

## Use it from your agent

This gives OpenCode, Pi, Codex or Claude Code remote Namespace sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine.

1. Set up your agents, if you haven't:

   ```sh
   npx @gitterm/cli@latest setup
   ```

2. Choose Namespace:

   ```sh
   gitterm sandbox setup
   ```

   Pick **Namespace**. Paste the token (saved in a file only you can read) or name the variable that holds it, such as `NSC_TOKEN`.

   You should see `Sandboxes run on Namespace, charged to your Namespace account (no Gitterm account or credits used).` and where the settings were saved.

3. Restart your agent and ask it `Which sandbox account are you using?`. In a terminal, `gitterm sandbox account` shows the same.

### Settings by hand

The settings are the same for every agent; only where they go differs. For Pi, Codex, Claude Code and the CLI, `~/.config/gitterm/sandbox.json`:

```json
{ "provider": "namespace", "apiKey": "{env:NSC_TOKEN}" }
```

For OpenCode, the same object under `sandbox` in the `@gitterm/opencode` plugin options:

```jsonc
{
  "plugins": [
    {
      "package": "@gitterm/opencode",
      "options": { "sandbox": { "provider": "namespace", "apiKey": "{env:NSC_TOKEN}" } },
    },
  ],
}
```

`apiKey` takes `{env:VAR}` or `{file:path}`. A literal key in `sandbox.json` is refused.

For an Arm machine in Namespace's EU region:

```json
{ "provider": "namespace", "apiKey": "{env:NSC_TOKEN}", "region": "eu", "arch": "arm64" }
```

### Account fields

| Field      | Required | Default            | What it does                                               |
| ---------- | -------- | ------------------ | ---------------------------------------------------------- |
| `provider` | Yes      | None               | `namespace`                                                |
| `apiKey`   | Yes      | None               | Your Namespace token, as `{env:VAR}` or `{file:path}`      |
| `region`   | No       | `us`               | Namespace API region: `us` or `eu`                         |
| `image`    | No       | `node:22-bookworm` | The registry image sandboxes run                           |
| `vcpus`    | No       | `4`                | vCPUs                                                      |
| `memoryMb` | No       | 2048 MB per vCPU   | Memory in MB. Namespace sizes Linux machines in 2 GB steps |
| `arch`     | No       | `amd64`            | `amd64`, or `arm64` for a Linux ARM64 machine              |

Settings that apply to every account, such as `limits` and `publicPreviews`, are in [Sandbox options](/docs/reference/opencode-plugin#sandbox-options).

## Use it from the SDK

### Sandboxes

`@gitterm/sdk/sandbox` creates Namespace sandboxes from your own code, with no agent inside:

```ts
import {
  captureSource,
  createSandboxBackend,
  createSandboxClient,
  resolveSandboxAccount,
} from "@gitterm/sdk/sandbox";

const account = await resolveSandboxAccount({ provider: "namespace", apiKey: "{env:NSC_TOKEN}" });
const sandboxes = createSandboxClient({ backend: createSandboxBackend(account) });

const sandbox = await sandboxes.create({ name: "ci", lifetimeMinutes: 30 });
await sandboxes.sync(sandbox, await captureSource(process.cwd()));
const job = await sandboxes.exec(sandbox, { command: "npm test", waitMs: 300_000 });
console.log(job.state.status, job.log.text);
await sandboxes.destroy(sandbox);
```

### Cloud workspaces without a Gitterm server

`@gitterm/sdk/direct` runs OpenCode workspaces on your Namespace account. Your app keeps the state and cleans up. Namespace can't pause, so each workspace is short-lived and ends at its deadline. Its agent URL is public, protected by the workspace password.

```ts
import { createDirectGittermClient } from "@gitterm/sdk/direct";

const direct = createDirectGittermClient({
  provider: { type: "namespace", apiToken: process.env.NSC_TOKEN! },
});
```

| Field                  | Required | Default                         | What it does                            |
| ---------------------- | -------- | ------------------------------- | --------------------------------------- |
| `apiToken`             | Yes      | None                            | Your Namespace token, as the value      |
| `region`               | No       | `us`                            | `us` or `eu`                            |
| `image`                | No       | Gitterm's OpenCode server image | The image the workspace runs            |
| `vcpus`                | No       | `2`                             | vCPUs                                   |
| `memoryMb`             | No       | 2048 MB per vCPU                | Memory in MB                            |
| `arch`                 | No       | `amd64`                         | `amd64` or `arm64`                      |
| `runtimeSetupCommands` | No       | None                            | Commands to run before the agent starts |
| `timeoutMs`            | No       | 1 hour                          | The instance deadline                   |

See [Direct provider mode](/docs/reference/sdk#direct-provider-mode).

## Things to know

- Previews are always public URLs. Create the sandbox with public previews, approved when the agent asks or by the `publicPreviews` option, or `sandbox_preview` fails. See [Previews by provider](/docs/sandboxes/jobs-and-previews#previews-by-provider).
- Namespace has no file API, so files move inside commands, in 64 KiB parts. Large uploads are slower than on other providers.
- A sandbox can't pause. On a server, an idle sandbox is deleted instead, and the agent creates a new one. See [Pausing](/docs/sandboxes/providers#pausing-managed-only).
- Namespace destroys an instance at its deadline. Your Namespace plan may cap it below 24 hours.
- A token made without `--expires_in` stops working after 24 hours. Sandboxes then fail until you make a new one.

## Other ways to use Namespace

- **Without a Namespace account:** Gitterm Cloud runs sandboxes and cloud workspaces for you, with $3 of free credit to start. See [Gitterm Cloud](/docs/cloud/overview) and [pricing](/pricing).
- **On your own Gitterm server:** an admin adds Namespace once, and every user can pick it. See [Namespace on a self-hosted server](/docs/self-hosting/providers#namespace).

## Related

- [Sandbox setup](/docs/sandboxes/setup)
- [Compare providers](/docs/sandboxes/providers)
- [CLI reference](/docs/reference/cli#sandboxes)
- [SDK reference](/docs/reference/sdk)
