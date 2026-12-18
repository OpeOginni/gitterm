---
title: CLI reference
nav: CLI
description: Every command and flag of the gitterm CLI (@gitterm/cli), grouped by what it manages.
---

The `gitterm` CLI (`@gitterm/cli`) signs you in, manages your cloud workspaces, and runs commands in remote sandboxes. Inside a cloud workspace it offers a smaller set of commands for that workspace's ports. Use this page to look up a command or flag.

## Install

```sh
npm install -g @gitterm/cli
# or run it without installing
npx @gitterm/cli@latest --help
```

Keep `@latest` when you run it with npx. Without it, npx can reuse an older copy it already has. `npx @gitterm/cli@latest setup` offers to install the `gitterm` command if it isn't installed.

## Global flags

| Flag        | Alias | What it does                                                                                   |
| ----------- | ----- | ---------------------------------------------------------------------------------------------- |
| `--help`    | `-h`  | Show help for any command                                                                      |
| `--version` | `-v`  | Show the CLI version                                                                           |
| `--json`    |       | Machine-readable output, on commands that support it. Errors are printed as JSON on stderr too |

## Account

| Command               | Flags                                                        | What it does                                                        |
| --------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------- |
| `gitterm login`       | `--server`, `-s` `<url>` (default `https://api.gitterm.dev`) | Sign in with a device code: open the printed URL and enter the code |
| `gitterm logout`      |                                                              | Remove the saved login                                              |
| `gitterm auth status` | `--json`                                                     | Show the signed-in account, plan, and server                        |

`gitterm login` saves the login in `~/.config/gitterm/cli.json`. The SDK and the OpenCode plugins use the same file. The login is a revocable `gt_...` API token, listed under **API tokens** in the dashboard.

For a self-hosted deployment, pass its API URL. Behind the bundled path-routing proxy, that is the `/api` path:

```sh
gitterm login --server https://gitterm.example.com/api
```

## Workspaces

`ws` is an alias for `workspace`. Every command accepts `--json`. `<workspaceId>` is the id that `gitterm workspace list` prints.

| Command                                     | Flags                                                                  | What it does                                                                               |
| ------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `gitterm workspace list`                    | `--status <active\|all\|terminated>` (default `active`), `--limit <n>` | List your workspaces                                                                       |
| `gitterm workspace get <workspaceId>`       |                                                                        | Show one workspace                                                                         |
| `gitterm workspace pause <workspaceId>`     |                                                                        | Pause a running workspace                                                                  |
| `gitterm workspace stop <workspaceId>`      |                                                                        | Alias for `pause`                                                                          |
| `gitterm workspace restart <workspaceId>`   |                                                                        | Resume a paused workspace                                                                  |
| `gitterm workspace terminate <workspaceId>` | `--yes`, `-y`                                                          | Terminate for good. Asks first unless you pass `--yes`. With `--json`, `--yes` is required |

The CLI does not create workspaces. Use the dashboard, the SDK, or `/cloud`. See [Cloud workspaces](/docs/workspaces/overview#ways-to-create-one).

## Sandboxes

`sb` is an alias for `sandbox`. Every command accepts `--json`, and `--account <name>` to use an account other than the selected one. For what sandboxes are and how to set up accounts, see [Sandbox setup](/docs/sandboxes/setup).

| Command                                                 | Flags                                                                                                                                                   | What it does                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gitterm sandbox setup`                                 |                                                                                                                                                         | Choose where sandboxes run: your Gitterm account or your own provider account. Offers a provider CLI login it finds, or takes a key (saved in `~/.config/gitterm/keys/`, readable only by you) or an environment variable name. Writes the accounts file                                                                  |
| `gitterm sandbox account`                               |                                                                                                                                                         | Show the selected account, its provider, and who is charged                                                                                                                                                                                                                                                               |
| `gitterm sandbox create`                                | `--name`, `--purpose`, `--lifetime <minutes>` (default 30), `--public`, `--snapshot <id\|none>`, `--session`, `--dir`, `--yes`/`-y`                     | Create a billable sandbox, named `<repo>: <purpose>` unless you pass `--name`. `--public` makes every preview public and can't be changed later. `--public` or `--no-public` overrides the `publicPreviews` setting. With setup snapshots on, it starts from the checkout's newest one unless `--snapshot` says otherwise |
| `gitterm sandbox list`                                  |                                                                                                                                                         | List live sandboxes for the account                                                                                                                                                                                                                                                                                       |
| `gitterm sandbox sync <sandboxId>`                      | `--dir <path>` (default: current directory), `--yes`/`-y`                                                                                               | Upload the checkout, including uncommitted changes                                                                                                                                                                                                                                                                        |
| `gitterm sandbox exec <sandboxId> <command>`            | `--cwd`, `--timeout <minutes>` (default 10), `--wait <seconds>` (default 60), `--background`, `--secret-env <NAME>`, `--session`, `--dir`, `--yes`/`-y` | Run a command as a durable job. `--background` returns at once. `--secret-env` passes a local variable (repeat it for more) and asks first. Variables from the `envFiles` setting are always set                                                                                                                          |
| `gitterm sandbox job <sandboxId> <jobId>`               | `--offset`, `--limit`, `--wait <seconds>`                                                                                                               | Show a job's status and output                                                                                                                                                                                                                                                                                            |
| `gitterm sandbox cancel <sandboxId> <jobId>`            |                                                                                                                                                         | Cancel a running job                                                                                                                                                                                                                                                                                                      |
| `gitterm sandbox preview <sandboxId> <port>`            | `--command <cmd>`, `--cwd`, `--public`/`--no-public`, `--serve`, `--yes`/`-y`                                                                           | Wait for a port to answer and print its URL. `--command` starts a server first. `--public` makes the port public (asks first), `--no-public` private again. `--serve` serves a private preview on a local URL until Ctrl-C                                                                                                |
| `gitterm sandbox artifact <sandboxId> <jobId> <path>`   |                                                                                                                                                         | Download a file a job produced into a local staging directory                                                                                                                                                                                                                                                             |
| `gitterm sandbox apply <sandboxId> <artifact> <target>` | `--yes`/`-y`                                                                                                                                            | Copy a downloaded artifact into its job's checkout. Refuses if the target changed since that job's snapshot                                                                                                                                                                                                               |
| `gitterm sandbox pause <sandboxId>`                     |                                                                                                                                                         | Pause a sandbox to stop billing. Its files are kept, and using it resumes it                                                                                                                                                                                                                                              |
| `gitterm sandbox rename <sandboxId> [activity]`         | `--name <name>`, `--dir`                                                                                                                                | Rename a GitTerm sandbox `<repo>: <activity>`, with the repo from the checkout, or to `--name` as given. Your own provider accounts can't rename                                                                                                                                                                          |
| `gitterm sandbox resume <sandboxId>`                    |                                                                                                                                                         | Resume a managed sandbox paused for inactivity                                                                                                                                                                                                                                                                            |
| `gitterm sandbox snapshot list`                         | `--dir`                                                                                                                                                 | List the setup snapshots for this checkout, or say why there are none                                                                                                                                                                                                                                                     |
| `gitterm sandbox snapshot save <sandboxId>`             | `--label` (required), `--note`, `--any-project`, `--replace <id>`, `--dir`                                                                              | Save a sandbox's setup as a snapshot. Needs `"snapshots": true`                                                                                                                                                                                                                                                           |
| `gitterm sandbox snapshot delete <snapshotId>`          |                                                                                                                                                         | Delete a setup snapshot                                                                                                                                                                                                                                                                                                   |
| `gitterm sandbox destroy <sandboxId>`                   |                                                                                                                                                         | Delete a sandbox and confirm with the provider that it is gone                                                                                                                                                                                                                                                            |

The `--lifetime` and `--timeout` defaults are the built-in sandbox limits; limits set in the accounts file change them.

`exec` and `job` exit with the job's exit code when it fails, or 1 when it timed out or was cancelled, so scripts and CI see the failure.

`create`, `sync` and `apply` ask for approval once per project: **Yes**, **Always in this project**, or **No**. `--yes` approves once, and `--always` approves and stops asking in this checkout, on this machine. `exec --secret-env` and `preview --public` ask every time. Without a terminal, or with `--json`, a step that needs approval fails with the code `NEEDS_APPROVAL` instead of prompting.

`--session` saves the agent session a sandbox or job is for, and `--dir` is the checkout (default: the current directory). Pi's tools pass both.

The CLI reads accounts from `~/.config/gitterm/sandbox.json`, or from the file in `GITTERM_SANDBOX_CONFIG`. Without the file, sandboxes go through the Gitterm account you are signed in to. It takes the same settings as the OpenCode plugin's [`sandbox` option](/docs/reference/opencode-plugin#sandbox-options). Keys are references, never values:

```json
{
  "account": "e2b",
  "accounts": {
    "e2b": { "provider": "e2b", "apiKey": "{env:E2B_API_KEY}" },
    "gitterm": { "size": "medium" }
  }
}
```

`apiKey` takes `{env:VAR}` or `{file:path}`, as in OpenCode config. A literal key in the file is refused. With `"publicPreviews": true`, `create` makes public previews without asking. Whether a provider can make a preview public: [Previews by provider](/docs/sandboxes/jobs-and-previews#previews-by-provider).

An account with `apiKey` uses your own provider key and needs no Gitterm login. E2B, Daytona, and exe.dev can also use a [provider CLI login](/docs/sandboxes/setup#direct-accounts). A single account can sit at the top level: `{ "provider": "e2b", "apiKey": "{env:E2B_API_KEY}" }`.

## Projects

| Command                                         | Flags    | What it does                                                                |
| ----------------------------------------------- | -------- | --------------------------------------------------------------------------- |
| `gitterm project`                               | `--json` | Show whether this project allows sandboxes and moving sessions to the cloud |
| `gitterm project disable <sandbox\|cloud\|all>` | `--json` | Turn them off for this project (the Git checkout's root), on this machine   |
| `gitterm project enable <sandbox\|cloud\|all>`  | `--json` | Turn them back on                                                           |
| `gitterm project reset`                         | `--json` | Forget this project's settings: everything on, and sandbox steps ask again  |

The switches are saved in `~/.config/gitterm/projects.json`, never in the repository, and cover every folder inside the checkout. With sandboxes off, `sandbox create`, `sync`, `exec`, `preview` and `snapshot save` refuse there; with cloud off, `move` does. The OpenCode plugin and Pi's extension follow the same switches. See [Turn Gitterm off for a project](/docs/sandboxes/setup#turn-gitterm-off-for-a-project).

## Inside a workspace

Gitterm installs the CLI in supported workspace images and gives it the workspace's own identity. When that identity is present, the CLI offers only these commands and never uses a saved user login. It can see only its own workspace.

| Command                                             | Flags                                 | What it does                                                                                                                                            |
| --------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gitterm workspace info`                            | `--json`                              | Show this workspace and its open ports                                                                                                                  |
| `gitterm workspace rename <activity>`               | `--repo <name>`, `--json`             | Title this workspace `<repo>: <activity>`. Keeps a name you set yourself. The repo comes from the workspace's repository, else `--repo` or the checkout |
| `gitterm ports list`                                | `--json`                              | List open ports                                                                                                                                         |
| `gitterm ports open <port>`                         | `--name <name>`, `--public`, `--json` | Open a port. Private unless you pass `--public`                                                                                                         |
| `gitterm ports visibility <port> <private\|public>` | `--json`                              | Change who can reach a port                                                                                                                             |
| `gitterm ports close <port>`                        | `--json`                              | Close a port                                                                                                                                            |

`port` is an alias for `ports`. See [Previews](/docs/workspaces/previews).

## Environment variables

| Variable                                                    | Required                      | Default                                                  | What it does                                                                                  |
| ----------------------------------------------------------- | ----------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `GITTERM_SERVER_URL`                                        | No                            | The saved login's server, then `https://api.gitterm.dev` | Gitterm API URL. Overrides the saved login                                                    |
| `GITTERM_API_TOKEN`                                         | No                            | The saved login's token                                  | A `gt_...` token from **API tokens**. Use it instead of `gitterm login`                       |
| `GITTERM_SANDBOX_CONFIG`                                    | No                            | `~/.config/gitterm/sandbox.json`                         | Path to the sandbox accounts file                                                             |
| `GITTERM_SANDBOX_SETTINGS`                                  | No                            | None                                                     | Sandbox settings as JSON, used instead of the file. Pi's extension sets it from Pi's settings |
| `WORKSPACE_API_URL`, `WORKSPACE_AUTH_TOKEN`, `WORKSPACE_ID` | Set by Gitterm in a workspace | None                                                     | The workspace's identity. All three must be set together                                      |

Environment variables win over the saved login.

## Related

- [SDK reference](/docs/reference/sdk)
- [Lifecycle](/docs/workspaces/lifecycle)
- [Sandboxes overview](/docs/sandboxes/overview)
