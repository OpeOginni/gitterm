---
title: InstaBox sandboxes for coding agents
nav: InstaBox
description: Give OpenCode, Pi, Codex and Claude Code remote InstaBox sandboxes — Linux Firecracker microVMs, GPUs, and dedicated Apple Silicon macOS boxes — with your own InstaBox API key.
---

[InstaBox](https://instabox.sh) runs persistent cloud sandboxes on Linux Firecracker microVMs, GPU hosts, and dedicated Apple Silicon macOS hardware. Use your own InstaBox account to give OpenCode, Pi, Codex and Claude Code remote sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine. You can also run cloud workspaces on it from the SDK or a self-hosted Gitterm server. InstaBox bills you directly, and you don't need a Gitterm account.

## At a glance

| What                | InstaBox                                                                   |
| ------------------- | -------------------------------------------------------------------------- |
| Sandboxes           | Yes, with your own key or on a self-hosted Gitterm server                  |
| Cloud workspaces    | Yes, with the SDK's direct mode or a self-hosted Gitterm server            |
| Default image       | InstaBox's Debian Firecracker microVM (4 vCPU, 8 GiB RAM, 20 GiB `/data`)  |
| Specialty machines  | Dedicated Apple Silicon macOS (16 GiB RAM, 128 GiB disk, Xcode CLT) & GPUs |
| Previews            | Private or public, chosen when the sandbox is created                      |
| Setup snapshots     | Yes                                                                        |
| Pause / resume      | Stateful memory suspend on Linux; disk-preserving stop/start on macOS      |
| Abandoned sandbox   | InstaBox deletes it at its lifetime                                        |
| Longest lifetime    | 24 hours                                                                   |
| CLI login supported | No                                                                         |

## Get an InstaBox API key

1. Sign in to the [InstaBox dashboard](https://dashboard.instabox.sh) and open [API keys](https://dashboard.instabox.sh/api-keys).
2. Create an API key with `machines:read`, `machines:write`, `machines:delete`, `machines:exec`, `images:read`, and `images:write` (for snapshots). It starts with `ibk_`.
3. Put it in an environment variable where your agent starts:

   ```sh
   export INSTABOX_API_KEY=ibk_...
   ```

## Use it from your agent

1. Set up your agents, if you haven't:

   ```sh
   npx @gitterm/cli@latest setup
   ```

2. Choose InstaBox:

   ```sh
   gitterm sandbox setup
   ```

   Pick **InstaBox** and paste your API key or reference `INSTABOX_API_KEY`.

3. Restart your agent and ask it `Which sandbox account are you using?`.

### Settings by hand

For Pi, Codex, Claude Code and the CLI (`~/.config/gitterm/sandbox.json`):

```json
{ "provider": "instabox", "apiKey": "{env:INSTABOX_API_KEY}" }
```

For OpenCode, the same object under `sandbox` in `@gitterm/opencode` plugin options:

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

### macOS boxes

InstaBox offers dedicated Apple Silicon macOS sandboxes (16 GiB RAM, 128 GiB disk, Xcode Command Line Tools) on the **Pro plan or higher**.

Because Apple's licensing requires leasing a physical Mac to one workspace at a time, InstaBox enforces a **24-hour minimum lease** per Mac (billed for the 24-hour block even if stopped or deleted early). To prevent accidental billing, Gitterm refuses to start a macOS box unless you explicitly set `"acceptMinimumLease": true`:

```json
{
  "provider": "instabox",
  "apiKey": "{env:INSTABOX_API_KEY}",
  "macOS": true,
  "acceptMinimumLease": true
}
```

On macOS sandboxes:

- The project lives in `/Users/Shared/gitterm`.
- Pause uses stop/start (keeping disk files; macOS hosts do not suspend RAM).
- Snapshots can save installed tools (such as full Xcode) for reuse across machines.

### Account fields

| Field                | Required | Default                   | What it does                                                                         |
| -------------------- | -------- | ------------------------- | ------------------------------------------------------------------------------------ |
| `provider`           | Yes      | None                      | `instabox`                                                                           |
| `apiKey`             | Yes      | None                      | Your InstaBox API key, as `{env:VAR}` or `{file:path}`                               |
| `orgId`              | No       | The key's org             | Organization ID to bill machines against                                             |
| `baseURL`            | No       | `https://api.instabox.sh` | Custom API endpoint for self-hosted or enterprise InstaBox                           |
| `template`           | No       | Default Linux template    | InstaBox template ID (e.g. `macos`)                                                  |
| `snapshot`           | No       | None                      | A snapshot ID every sandbox starts from                                              |
| `vcpus`              | No       | `4`                       | vCPU count on paid plans (omit on Free plan or macOS)                                |
| `memMiB`             | No       | `8192`                    | Memory in MiB on paid plans (omit on Free plan or macOS)                             |
| `gpu`                | No       | None                      | GPU selector (e.g. `l4` or `l4:2`)                                                   |
| `macOS`              | No       | `false`                   | Provision a dedicated Apple Silicon macOS box (`templateId: "macos"`)                |
| `acceptMinimumLease` | No       | `false`                   | Explicitly accept InstaBox's 24-hour minimum Mac lease (required when `macOS: true`) |

## Use it from the SDK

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
