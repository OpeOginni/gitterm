---
title: exe.dev sandboxes for coding agents
nav: exe.dev
description: Give OpenCode, Pi, Codex and Claude Code remote exe.dev sandboxes with your own exe.dev token or SSH key. Set it up with the gitterm CLI, a config file or the SDK; exe.dev bills you directly.
---

[exe.dev](https://exe.dev) runs persistent Linux VMs. Use your own exe.dev account to give OpenCode, Pi, Codex and Claude Code remote sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine. You can also run cloud workspaces on it from the SDK. exe.dev bills you directly, and you don't need a Gitterm account.

> [!WARNING]
> exe.dev never deletes a VM on its own. With your own token, a sandbox left behind by a crash keeps running, and billing, until you destroy it. A direct exe.dev account must set `"allowUnboundedLifetime": true` to accept that, or creation is refused. Destroy sandboxes yourself with `sandbox_destroy`, and find leftovers with `sandbox_list`.

## At a glance

| What                | exe.dev                                                                  |
| ------------------- | ------------------------------------------------------------------------ |
| Sandboxes           | Yes, with your own key                                                   |
| Cloud workspaces    | With the SDK's direct mode                                               |
| Default image       | `node:22-bookworm`                                                       |
| Previews            | Always private with your own token, ports 3000 to 9999                   |
| Setup snapshots     | No                                                                       |
| Abandoned sandbox   | Never deleted by exe.dev. Only a managed account ends it at its lifetime |
| Longest lifetime    | 24 hours                                                                 |
| CLI login supported | Yes, an SSH key that `ssh exe.dev` accepts                               |

## Get an exe.dev token

You don't need to make a token if `ssh exe.dev` works on your machine. Leave `apiKey` out and Gitterm signs a 30-day token with the SSH key that command uses. Nothing is created in your exe.dev account. The token includes every command Gitterm needs.

To make a token yourself instead:

1. Sign it with an SSH key on your exe.dev account, as in exe.dev's [HTTPS API local key creation](https://exe.dev/docs/https-api-local-key). Use these permissions, with `exp` set to when the token should stop working, as a Unix time (here 1 January 2027). Keep it on one line with no whitespace between the fields, as exe.dev requires:

   ```text
   {"exp":1798761600,"cmds":["new","ls","ssh","pause","resume","rm","ssh-key generate-api-key","ssh-key list","ssh-key remove"]}
   ```

   Or run `ssh exe.dev ssh-key generate-api-key` with the same commands in `--cmds`. See exe.dev's [HTTPS API](https://exe.dev/docs/https-api#authentication).

2. Put it in an environment variable where your agent starts:

   ```sh
   export EXEDEV_API_KEY=exe0...
   ```

What the commands are for:

- `new`, `ls`, `ssh`, `pause`, `resume` and `rm` are required. Without them, exe.dev rejects the request.
- `ssh-key generate-api-key` is needed for private previews.
- With `ssh-key list` and `ssh-key remove`, destroying a sandbox also removes its preview key. Without them, the key stays until it expires with your token.
- List subcommands in full. `ssh-key` alone allows none of them.

## Use it from your agent

This gives OpenCode, Pi, Codex or Claude Code remote exe.dev VMs for builds, tests and previews, while the conversation and checkout stay on your machine.

1. Set up your agents, if you haven't:

   ```sh
   npx @gitterm/cli@latest setup
   ```

2. Choose exe.dev:

   ```sh
   gitterm sandbox setup
   ```

   Pick **exe.dev**. If `ssh exe.dev` works, it offers to use that SSH key. Otherwise paste the token (saved in a file only you can read) or name the variable that holds it, such as `EXEDEV_API_KEY`. Then accept that exe.dev never deletes a sandbox by itself; setup stops if you don't.

   You should see `Sandboxes run on exe.dev, charged to your exe.dev account (no Gitterm account or credits used).` and where the settings were saved.

3. Restart your agent and ask it `Which sandbox account are you using?`. In a terminal, `gitterm sandbox account` shows the same.

### Settings by hand

The settings are the same for every agent; only where they go differs. For Pi, Codex, Claude Code and the CLI, `~/.config/gitterm/sandbox.json`:

```json
{ "provider": "exedev", "apiKey": "{env:EXEDEV_API_KEY}", "allowUnboundedLifetime": true }
```

To use your SSH key instead of a token, leave `apiKey` out:

```json
{ "provider": "exedev", "allowUnboundedLifetime": true }
```

For OpenCode, the same object under `sandbox` in the `@gitterm/opencode` plugin options:

```jsonc
{
  "plugins": [
    {
      "package": "@gitterm/opencode",
      "options": {
        "sandbox": {
          "provider": "exedev",
          "apiKey": "{env:EXEDEV_API_KEY}",
          "allowUnboundedLifetime": true,
        },
      },
    },
  ],
}
```

`apiKey` takes `{env:VAR}` or `{file:path}`. A literal token is refused.

### Account fields

| Field                    | Required                   | Default                          | What it does                                                        |
| ------------------------ | -------------------------- | -------------------------------- | ------------------------------------------------------------------- |
| `provider`               | Yes                        | None                             | `exedev`                                                            |
| `allowUnboundedLifetime` | Yes (`true`)               | `false`                          | Accepts that a crashed sandbox runs until you destroy it            |
| `apiKey`                 | No, if `ssh exe.dev` works | A token signed with your SSH key | Your exe.dev token, as `{env:VAR}` or `{file:path}`                 |
| `image`                  | No                         | `node:22-bookworm`               | The container image VMs start from                                  |
| `cpu`, `memory`, `disk`  | No                         | exe.dev's default size           | VM size as exe.dev's `new` takes it, such as `4`, `"8GB"`, `"20GB"` |

Settings that apply to every account, such as `limits`, `snapshots` and `publicPreviews`, are in [Sandbox options](/docs/reference/opencode-plugin#sandbox-options).

## Use it from the SDK

### Sandboxes

`@gitterm/sdk/sandbox` creates exe.dev VMs from your own code, with no agent inside:

```ts
import {
  captureSource,
  createSandboxBackend,
  createSandboxClient,
  resolveSandboxAccount,
} from "@gitterm/sdk/sandbox";

const account = await resolveSandboxAccount({
  provider: "exedev",
  apiKey: "{env:EXEDEV_API_KEY}",
  allowUnboundedLifetime: true,
});
const sandboxes = createSandboxClient({ backend: createSandboxBackend(account) });

const sandbox = await sandboxes.create({ name: "ci", lifetimeMinutes: 30 });
try {
  await sandboxes.sync(sandbox, await captureSource(process.cwd()));
  const job = await sandboxes.exec(sandbox, { command: "npm test", waitMs: 300_000 });
  console.log(job.state.status, job.log.text);
} finally {
  // exe.dev never deletes the VM itself.
  await sandboxes.destroy(sandbox);
}
```

### Cloud workspaces without a Gitterm server

`@gitterm/sdk/direct` runs OpenCode workspaces on your exe.dev account. Your app keeps the state and cleans up. exe.dev never deletes a workspace VM, so terminate every workspace you create.

```ts
import { createDirectGittermClient } from "@gitterm/sdk/direct";

const direct = createDirectGittermClient({
  provider: { type: "exedev", apiToken: process.env.EXEDEV_API_KEY! },
});
```

| Field                   | Required | Default                         | What it does                                                          |
| ----------------------- | -------- | ------------------------------- | --------------------------------------------------------------------- |
| `apiToken`              | Yes      | None                            | Your exe.dev token, as the value. It needs every command listed above |
| `image`                 | No       | Gitterm's OpenCode server image | The image VMs start from                                              |
| `cpu`, `memory`, `disk` | No       | exe.dev's default size          | VM size, such as `4`, `"8GB"`, `"20GB"`                               |
| `runtimeSetupCommands`  | No       | None                            | Commands run before the agent starts                                  |

To run the agent on a VM you already have, pass `exedev: { existingVmName: "my-vm" }` when creating the workspace. Terminating that workspace stops the agent and keeps the VM.

See [Direct provider mode](/docs/reference/sdk#direct-provider-mode).

## Things to know

- exe.dev never deletes a VM. On a managed account, Gitterm ends it at its lifetime. With your own token, only you can.
- Each exe.dev request is limited to 30 seconds and 64 KB, and takes about 2 seconds. Longer commands run detached, and files upload in parts: a 10 MiB upload takes about 40 seconds.
- Previews support ports 3000 to 9999. With your own token they are always private: they need an access header, which Gitterm's local proxy adds. Each private preview adds a key for its VM to your exe.dev account. With a managed account, Gitterm serves the preview, so it can be private or public. See [Previews by provider](/docs/sandboxes/jobs-and-previews#previews-by-provider).
- exe.dev has no labels, so the owning account is kept as a hash in the VM name (`gitterm-sbx-…`).
- Pausing a workspace saves the VM's memory to disk and frees its CPU and memory. Resuming restores it. exe.dev workspaces don't offer SSH editor access.
- [Setup snapshots](/docs/sandboxes/setup#setup-snapshots) are not available on exe.dev.

## Other ways to use exe.dev

- **Without a exe.dev account:** Gitterm Cloud runs sandboxes and cloud workspaces for you, with $3 of free credit to start. See [Gitterm Cloud](/docs/cloud/overview) and [pricing](/pricing).
- **On your own Gitterm server:** an admin adds exe.dev once, and every user can pick it. See [exe.dev on a self-hosted server](/docs/self-hosting/providers#exedev).

## Related

- [Sandbox setup](/docs/sandboxes/setup)
- [Compare providers](/docs/sandboxes/providers)
- [CLI reference](/docs/reference/cli#sandboxes)
- [SDK reference](/docs/reference/sdk)
