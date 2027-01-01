---
title: E2B sandboxes for coding agents
nav: E2B
description: Give OpenCode, Pi, Codex and Claude Code remote E2B sandboxes with your own E2B API key. Set it up with the gitterm CLI, a config file or the SDK; E2B bills you directly.
---

[E2B](https://e2b.dev) runs isolated cloud sandboxes. Use your own E2B account to give OpenCode, Pi, Codex and Claude Code remote sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine. You can also run cloud workspaces on it from the SDK. E2B bills you directly, and you don't need a Gitterm account.

## At a glance

| What                | E2B                                                   |
| ------------------- | ----------------------------------------------------- |
| Sandboxes           | Yes, with your own key                                |
| Cloud workspaces    | With the SDK's direct mode                            |
| Default image       | E2B's `base` template, with 4 vCPU and 8 GB of memory |
| Previews            | Private or public, chosen when the sandbox is created |
| Setup snapshots     | Yes                                                   |
| Abandoned sandbox   | E2B deletes it at its lifetime, even while it is busy |
| Longest lifetime    | 24 hours                                              |
| CLI login supported | Yes, `e2b auth login`                                 |

## Get an E2B API key

1. Sign in to the [E2B console](https://console.e2b.dev) and open the **API keys** tab.
2. Create a key and copy it.
3. Put it in an environment variable where your agent starts:

   ```sh
   export E2B_API_KEY=e2b_...
   ```

If you already use E2B's CLI, `e2b auth login` is enough: Gitterm can use the team API key it saved in `~/.e2b/config.json`, and you can leave `apiKey` out.

## Use it from your agent

This gives OpenCode, Pi, Codex or Claude Code remote E2B sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine.

1. Set up your agents, if you haven't:

   ```sh
   npx @gitterm/cli@latest setup
   ```

2. Choose E2B:

   ```sh
   gitterm sandbox setup
   ```

   Pick **E2B**. If it finds an `e2b auth login`, it offers to use it. Otherwise paste the key (saved in a file only you can read) or name the variable that holds it, such as `E2B_API_KEY`.

   You should see `Sandboxes run on E2B, charged to your E2B account (no Gitterm account or credits used).` and where the settings were saved.

3. Restart your agent and ask it `Which sandbox account are you using?`. In a terminal, `gitterm sandbox account` shows the same.

### Settings by hand

The settings are the same for every agent; only where they go differs. For Pi, Codex, Claude Code and the CLI, `~/.config/gitterm/sandbox.json`:

```json
{ "provider": "e2b", "apiKey": "{env:E2B_API_KEY}" }
```

For OpenCode, the same object under `sandbox` in the `@gitterm/opencode` plugin options:

```jsonc
{
  "plugins": [
    {
      "package": "@gitterm/opencode",
      "options": { "sandbox": { "provider": "e2b", "apiKey": "{env:E2B_API_KEY}" } },
    },
  ],
}
```

`apiKey` takes `{env:VAR}` or `{file:path}`. A literal key in `sandbox.json` is refused.

### Account fields

| Field      | Required                        | Default                         | What it does                                                                                              |
| ---------- | ------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `provider` | Yes                             | None                            | `e2b`                                                                                                     |
| `apiKey`   | No, if you ran `e2b auth login` | The E2B CLI login               | Your E2B API key, as `{env:VAR}` or `{file:path}`                                                         |
| `template` | No                              | Gitterm's public copy of `base` | The E2B template sandboxes start from. It sets the CPU and memory: E2B's own `base` has 2 vCPU and 512 MB |

Settings that apply to every account, such as `limits`, `snapshots` and `publicPreviews`, are in [Sandbox options](/docs/reference/opencode-plugin#sandbox-options).

## Use it from the SDK

### Sandboxes

`@gitterm/sdk/sandbox` creates E2B sandboxes from your own code, with no agent inside:

```ts
import {
  captureSource,
  createSandboxBackend,
  createSandboxClient,
  resolveSandboxAccount,
} from "@gitterm/sdk/sandbox";

const account = await resolveSandboxAccount({ provider: "e2b", apiKey: "{env:E2B_API_KEY}" });
const sandboxes = createSandboxClient({ backend: createSandboxBackend(account) });

const sandbox = await sandboxes.create({ name: "ci", lifetimeMinutes: 30 });
await sandboxes.sync(sandbox, await captureSource(process.cwd()));
const job = await sandboxes.exec(sandbox, { command: "npm test", waitMs: 300_000 });
console.log(job.state.status, job.log.text);
await sandboxes.destroy(sandbox);
```

### Cloud workspaces without a Gitterm server

`@gitterm/sdk/direct` runs OpenCode workspaces on your E2B account. Your app keeps the state and cleans up.

```ts
import { createDirectGittermClient } from "@gitterm/sdk/direct";

const direct = createDirectGittermClient({
  provider: { type: "e2b", apiKey: process.env.E2B_API_KEY!, size: "standard" },
});
```

| Field        | Required | Default    | What it does                                     |
| ------------ | -------- | ---------- | ------------------------------------------------ |
| `apiKey`     | Yes      | None       | Your E2B API key, as the value                   |
| `size`       | No       | `standard` | `standard` or `large`                            |
| `templateId` | No       | None       | A specific E2B template; overrides `size`        |
| `timeoutMs`  | No       | 10 minutes | How long the sandbox lives before E2B deletes it |

See [Direct provider mode](/docs/reference/sdk#direct-provider-mode).

## Things to know

- E2B deletes a sandbox when its lifetime ends, even while a command is running. Reconnecting can't extend it.
- Previews can be private (they need an access header, which Gitterm's local proxy adds) or public. Choose when the sandbox is created. With a managed account, Gitterm serves the preview, so a private one opens in your browser when you're signed in. See [Previews by provider](/docs/sandboxes/jobs-and-previews#previews-by-provider).
- [Setup snapshots](/docs/sandboxes/setup#setup-snapshots) work with your own key and on a server.

## Other ways to use E2B

- **Without a E2B account:** Gitterm Cloud runs sandboxes and cloud workspaces for you, with $3 of free credit to start. See [Gitterm Cloud](/docs/cloud/overview) and [pricing](/pricing).
- **On your own Gitterm server:** an admin adds E2B once, and every user can pick it. See [E2B on a self-hosted server](/docs/self-hosting/providers#e2b).

## Related

- [Sandbox setup](/docs/sandboxes/setup)
- [Compare providers](/docs/sandboxes/providers)
- [CLI reference](/docs/reference/cli#sandboxes)
- [SDK reference](/docs/reference/sdk)
