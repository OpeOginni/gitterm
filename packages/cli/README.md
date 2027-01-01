# @gitterm/cli

Command-line interface for [GitTerm](https://gitterm.dev): move your coding agent's session
to a cloud workspace and back, and manage your workspaces from the terminal.

## Installation

```bash
# Run directly with npx
npx @gitterm/cli@latest --help

# Or install globally
npm install -g @gitterm/cli
```

## Set up your agents

```bash
npx @gitterm/cli@latest setup
```

It finds the agents on this machine and asks before setting up each one. If the `gitterm`
command isn't installed, it also offers to install it globally. If an older version is
installed, it offers to update it.

- **OpenCode:** installs the `@gitterm/opencode` plugin: `sandbox_*` tools, and `/move` and
  `/return`.
- **Pi:** installs GitTerm's Pi extension, with the same tools and commands. The extension doesn't
  update itself: if Pi still shows `/cloud` and `/cloud-return`, run
  `npx @gitterm/cli@latest setup` again, then restart Pi.
- **T3 Code:** nothing to install. T3 Code moves threads itself; `gitterm t3 link` gives it a
  cloud workspace to move to.
- **Every agent that reads skills** (Claude Code, Codex, ...): the `gitterm-cloud` skill, so you
  can ask the agent to move its session to the cloud, and the `gitterm-sandbox` skill, so it
  knows how to run builds and tests on another machine when you ask for it.

Then it offers to sign you in (the same page creates an account if you don't have one), and to
run sandboxes on your own provider account instead of your GitTerm plan: the same as
`gitterm sandbox setup`, which picks the provider and takes its key or CLI login, so you never
edit a config file. `gitterm project disable sandbox` (or `cloud`, `all`) turns either off for
one project on this machine, and every agent integration honours it.
`--yes` sets up every agent found without asking.

## Upgrade

```bash
gitterm upgrade
```

Updates the global CLI to the latest version, then refreshes the integrations and skills for
every agent found on this machine. It skips sign-in and provider-setup prompts. It does not
update the agents themselves.

## Quick Start

```bash
# 1. Sign in (device-code flow: visit the printed URL and enter the code)
gitterm login

# 2. List your workspaces
gitterm workspace list

# 3. Manage a workspace
gitterm workspace pause <workspaceId>
gitterm workspace resume <workspaceId>
```

## Run a command on another machine

```bash
gitterm run -- npm test
gitterm run --machine large -- "cargo build && cargo test"
```

Sends this checkout, uncommitted changes included, to a sandbox, installs the project's
dependencies when they changed, prints the output as it comes, and exits with the command's exit
code. The sandbox is kept for the next run. The first time, it asks: once, always in this project
(`--always`), or in every project on this computer (`--everywhere`). On a GitTerm account those
stop at $5 a month; `gitterm sandbox limit` changes that.

`gitterm sandbox auto on` keeps tests, linters and type checks on this computer until it is busy or
its disk is nearly full, and sends them to a sandbox then, while your agent types `npm test` as
usual. It is off by default.

## Remote sandboxes

Run builds, tests, and previews in a sandbox without a remote agent. Accounts live in
`~/.config/gitterm/sandbox.json`, which holds names only. Keys come from environment
variables:

```json
{
  "account": "e2b",
  "accounts": {
    "e2b": { "provider": "e2b", "apiKey": "{env:E2B_API_KEY}" },
    "gitterm": { "size": "medium" }
  }
}
```

```bash
gitterm sandbox account                     # selected account, provider, who is charged
gitterm sandbox create --lifetime 30
gitterm sandbox list                        # live sandboxes for the account, with their repo
gitterm sandbox sync <id>                   # current checkout, including uncommitted changes
gitterm sandbox exec <id> "npm test" --wait 300
gitterm sandbox job <id> <jobId> --offset 0 --limit 65536
gitterm sandbox cancel <id> <jobId>
gitterm sandbox preview <id> 3000 --command "npm run dev" --name "Web app" --serve
gitterm sandbox artifact <id> <jobId> dist/app.tar.gz
gitterm sandbox apply <id> <localPath> dist/app.tar.gz  # checked against that job's snapshot
gitterm sandbox resume <id>
gitterm sandbox rename <id> "run e2e tests" # GitTerm accounts only
gitterm sandbox delete <id>
```

Add `--account <name>` to use another account. Direct accounts need no Gitterm login.
`exec` and `job` exit with the job's exit code when it fails (1 if it timed out or was
cancelled), so scripts and CI see the failure.
See [Agent sandboxes](../../docs/agent-sandboxes.md).

## Switching servers (hosted vs self-hosted)

By default the CLI talks to the hosted GitTerm API at `https://api.gitterm.dev`.
If you run your own GitTerm instance, point the CLI at that server instead.

### Option 1: Login with `--server`

```bash
# Hosted (default)
gitterm login

# Self-hosted
gitterm login --server https://gitterm.example.com

# Local development
gitterm login --server http://localhost:3000
```

The chosen URL is saved in `~/.config/gitterm/cli.json` and used by later commands.

### Option 2: Environment variables

Env vars override the saved config (useful for CI or one-off commands):

```bash
export GITTERM_SERVER_URL=https://gitterm.example.com
export GITTERM_API_TOKEN=gt_...   # from API tokens in the dashboard

gitterm auth status
gitterm workspace list
```

| Variable             | Purpose                                 |
| -------------------- | --------------------------------------- |
| `GITTERM_SERVER_URL` | API base URL (no trailing path)         |
| `GITTERM_API_TOKEN`  | `gt_...` token; skips device-code login |

Resolution order for each request: **explicit options / env vars → saved CLI config → default hosted URL** (for login only).

Check which server you are on:

```bash
gitterm auth status
# Server: http://localhost:3000
```

## Commands

| Command                                                                              | Description                      |
| ------------------------------------------------------------------------------------ | -------------------------------- |
| `gitterm setup [--yes]`                                                              | Set up your agents and sign in   |
| `gitterm run [--machine <name>] -- <command>`                                        | Run a command on another machine |
| `gitterm sandbox auto [on\|off]`                                                     | Send tests when this is busy     |
| `gitterm move [message]`                                                             | Move this session to the cloud   |
| `gitterm return [workspaceId]`                                                       | Bring a moved session back       |
| `gitterm moves`                                                                      | List sessions in the cloud       |
| `gitterm t3 link [--repo <url> \| --no-repo] [--name <name>]`                        | Link a T3 Code workspace         |
| `gitterm t3 unlink [workspaceId]`                                                    | Unlink and delete it             |
| `gitterm login [--server <url>]`                                                     | Sign in via device-code flow     |
| `gitterm logout`                                                                     | Clear saved credentials          |
| `gitterm auth status [--json]`                                                       | Show the logged-in account       |
| `gitterm workspace list [--status <active\|all\|terminated>] [--limit <n>] [--json]` | List your workspaces             |
| `gitterm workspace get [workspaceId] [--json]`                                       | Show details for a workspace     |
| `gitterm workspace pause [workspaceId] [--json]`                                     | Pause a running workspace        |
| `gitterm workspace resume [workspaceId] [--json]`                                    | Resume a paused workspace        |
| `gitterm workspace delete [workspaceId] [--yes] [--json]`                            | Delete a workspace permanently   |

In a terminal, leave out `workspaceId` to pick an active workspace. Pass the ID
when using `--json` or running without a terminal. If more than one session is in
the cloud and `gitterm return` can't match the current session, it offers a picker.

`ws` works as a shorthand for `workspace`. All read/write commands accept `--json`
for machine-readable output (errors are emitted as JSON on stderr too), which makes
the CLI easy to drive from scripts and editor plugins.

## Authentication

`gitterm login` uses a device-code flow: it prints a verification URL and a short
code, you approve the device in your browser, and the CLI receives a user API token.

- Credentials are stored in `~/.config/gitterm/cli.json`
- The same token works with [`@gitterm/sdk`](https://www.npmjs.com/package/@gitterm/sdk)
  and other GitTerm integrations
- Create revocable tokens under **API tokens** in the dashboard
  and pass them via `GITTERM_API_TOKEN` (with optional `GITTERM_SERVER_URL`)

## Inside a GitTerm workspace

GitTerm injects a separate workspace identity and installs the CLI in supported agent
images. When those credentials are present, the CLI switches to a restricted command set:

```bash
gitterm workspace info
gitterm workspace rename "fix login redirect"   # unless you named it
gitterm ports list
gitterm ports open 3000 --name app
gitterm ports open 8080 --name api --public
gitterm ports visibility 3000 public
gitterm ports close 3000
```

Ports are private by default: only your signed-in GitTerm browser session can reach the URL.
Public ports can be reached by anyone with the URL, which is what APIs and webhooks need.

No account commands are exposed in this mode. The workspace cannot list or operate on
other workspaces and cannot create a workspace. The CLI does not fall back to a saved user
login when any workspace identity variable is present.

## Programmatic use

This CLI is a thin layer over `@gitterm/sdk`. If you are building an integration,
use the SDK directly:

```ts
import { createGittermClient } from "@gitterm/sdk";

const client = createGittermClient(); // reads the CLI's saved login
const { workspaces } = await client.workspaces.list();
```

## License

MIT
