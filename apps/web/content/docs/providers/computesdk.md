---
title: ComputeSDK sandboxes for coding agents
nav: ComputeSDK
description: Give OpenCode, Pi, Codex and Claude Code remote sandboxes through ComputeSDK's Sandbox Router with your own ComputeSDK API key. Set it up with the gitterm CLI, a config file or the SDK.
---

[ComputeSDK](https://www.computesdk.com) runs sandboxes on many providers through one API, its Sandbox Router. Use your own ComputeSDK account to give OpenCode, Pi, Codex and Claude Code remote sandboxes for builds, tests and previews, while the conversation and checkout stay on your machine. ComputeSDK bills your ComputeSDK credits, or the provider keys you connected there, and you don't need a Gitterm account.

ComputeSDK runs **sandboxes only**. The router can't pause a sandbox, so it can't hold a cloud workspace between sessions. A sandbox ends at its lifetime instead of pausing.

## At a glance

| What                | ComputeSDK                                                |
| ------------------- | --------------------------------------------------------- |
| Sandboxes           | Yes, with your own key                                    |
| Cloud workspaces    | No                                                        |
| Where it runs       | Your saved routing in ComputeSDK, or your `providerOrder` |
| Default image       | The chosen provider's default                             |
| Previews            | Always public                                             |
| Setup snapshots     | No                                                        |
| Abandoned sandbox   | Ended at its lifetime                                     |
| Longest lifetime    | 24 hours, or less where the chosen provider caps it       |
| CLI login supported | No                                                        |

## Get a ComputeSDK API key

1. Sign in to the [ComputeSDK console](https://platform.computesdk.com) and create an organization API key.
2. Add credit, or connect your own provider keys in the console, so the router has somewhere to place sandboxes. Choose where sandboxes go in the console's routing settings.
3. Put the key in an environment variable where your agent starts. `COMPUTE_API_KEY` is the name ComputeSDK's own tools use:

   ```sh
   export COMPUTE_API_KEY=...
   ```

## Pick your providers

Leave `providerOrder` out to use your organization's saved routing in ComputeSDK Settings. That is the default, and the only way to spend ComputeSDK credits.

Set `providerOrder`, such as `["e2b", "daytona"]`, to bypass the saved routing: the router then tries those providers in order with the provider keys connected to your organization (bring your own key). It doesn't use ComputeSDK credits.

Either way, each provider lays out its machine, tools and ports differently, so route sandboxes to providers you've tried. Two sandboxes on different providers can behave differently.

Some providers only open the ports declared when a sandbox is created, such as Modal and Vercel. Gitterm opens ports later, so previews don't work on those through the router. Put a provider that opens ports on demand first if you need previews.

## Use it from your agent

1. Set up your agents, if you haven't:

   ```sh
   npx @gitterm/cli@latest setup
   ```

2. Choose ComputeSDK:

   ```sh
   gitterm sandbox setup
   ```

   Pick **ComputeSDK**. Paste the key (saved in a file only you can read) or name the variable that holds it, such as `COMPUTE_API_KEY`. Then press Enter to use your saved routing in ComputeSDK Settings, or list providers to use with your connected keys, in order, such as `e2b, daytona`. Pressing Enter clears an order saved before.

   You should see `Sandboxes run on ComputeSDK, charged to your ComputeSDK account (no Gitterm account or credits used).` and where the settings were saved.

3. Restart your agent and ask it `Which sandbox account are you using?`. In a terminal, `gitterm sandbox account` shows the same.

### Settings by hand

The settings are the same for every agent; only where they go differs. For Pi, Codex, Claude Code and the CLI, `~/.config/gitterm/sandbox.json`:

```json
{
  "provider": "computesdk",
  "apiKey": "{env:COMPUTE_API_KEY}"
}
```

Add `"providerOrder": ["e2b", "daytona"]` only to use your connected provider keys instead of the saved routing.

For OpenCode, the same object under `sandbox` in the `@gitterm/opencode` plugin options.

`apiKey` takes `{env:VAR}` or `{file:path}`. A literal key in `sandbox.json` is refused.

### Account fields

| Field           | Required | Default                       | What it does                                                                                                                                   |
| --------------- | -------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider`      | Yes      | None                          | `computesdk`                                                                                                                                   |
| `apiKey`        | Yes      | None                          | Your ComputeSDK API key, as `{env:VAR}` or `{file:path}`                                                                                       |
| `providerOrder` | No       | Your saved routing            | Providers to try, in order, such as `["e2b", "daytona"]`, with your connected provider keys. Bypasses the saved routing and ComputeSDK credits |
| `size`          | No       | 4 vCPU and 8 GB               | `small`, `medium`, `large`, `xlarge`, `2xlarge` or `3xlarge`                                                                                   |
| `image`         | No       | The chosen provider's default | A provider-specific image or template                                                                                                          |

Settings that apply to every account, such as `limits` and `publicPreviews`, are in [Sandbox options](/docs/reference/opencode-plugin#sandbox-options).

## Use it from the SDK

`@gitterm/sdk/sandbox` creates ComputeSDK sandboxes from your own code, with no agent inside:

```ts
import {
  captureSource,
  createSandboxBackend,
  createSandboxClient,
  resolveSandboxAccount,
} from "@gitterm/sdk/sandbox";

const account = await resolveSandboxAccount({
  provider: "computesdk",
  apiKey: "{env:COMPUTE_API_KEY}",
});
const sandboxes = createSandboxClient({ backend: createSandboxBackend(account) });

const sandbox = await sandboxes.create({ name: "ci", lifetimeMinutes: 30 });
await sandboxes.sync(sandbox, await captureSource(process.cwd()));
const job = await sandboxes.exec(sandbox, { command: "npm test", waitMs: 300_000 });
console.log(job.state.status, job.log.text);
await sandboxes.destroy(sandbox);
```

The SDK's direct mode (`@gitterm/sdk/direct`) runs cloud workspaces, so it doesn't offer ComputeSDK.

## Things to know

- Gitterm keeps its files in `/tmp/gitterm` on every provider, since that's the one folder each lets the command user write.
- Previews are always public URLs. Create the sandbox with public previews, approved when the agent asks or by the `publicPreviews` option. See [Previews by provider](/docs/sandboxes/jobs-and-previews#previews-by-provider).
- Files go up in 2 MB parts and come back in 1 MB parts, so large uploads take a little longer than on a provider with its own file transfer.
- The router answers when it has placed a sandbox. Gitterm waits until the sandbox runs commands before using it.
- Running out of ComputeSDK credit stops new sandboxes on the saved routing. Check your balance in the ComputeSDK console.

## Other ways to use ComputeSDK

- **Without a ComputeSDK account:** Gitterm Cloud runs sandboxes and cloud workspaces for you, with $3 of free credit to start. See [Gitterm Cloud](/docs/cloud/overview) and [pricing](/pricing).
- **On your own Gitterm server:** an admin adds ComputeSDK once, and every user can pick it for sandboxes. See [ComputeSDK on a self-hosted server](/docs/self-hosting/providers#computesdk).

## Related

- [Sandbox setup](/docs/sandboxes/setup)
- [Compare providers](/docs/sandboxes/providers)
- [CLI reference](/docs/reference/cli#sandboxes)
- [SDK reference](/docs/reference/sdk)
