# Agent sandboxes

A local agent can run builds, tests, and preview servers in a remote sandbox while the
conversation and the checkout stay on your machine. This is separate from `/cloud`, which
moves the conversation and checkout into a remote OpenCode workspace.

A sandbox runs no coding agent and receives no model credentials. It only gets the
source you sync and the commands you run. Sandboxes use plain images (for example
`node:22-bookworm-slim`). The one exception is Boat: its base image cannot be replaced and
includes an `opencode` binary, which is never started.

## Modes

An account's mode follows from its settings: with `apiKey` it is `direct`,
without it `managed`. An `e2b`, `daytona`, or `exedev` account without `apiKey`, `serverUrl`,
`token`, or `size` is also `direct`: it uses the key the E2B or Daytona CLI saved, or a
30-day exe.dev token signed locally with the SSH key `ssh exe.dev` uses (`cli-login.ts`).

| Mode                      | Who runs the provider account | Who pays                                        | Needs a Gitterm account |
| ------------------------- | ----------------------------- | ----------------------------------------------- | ----------------------- |
| `managed`                 | The Gitterm deployment        | Your Gitterm plan (usage sessions, plan limits) | Yes                     |
| `direct` (bring your own) | You                           | Your provider account                           | No                      |

On gitterm.dev, managed sandboxes are Gitterm's own: the account sets `"size": "small" |
"medium"` and no provider, and finished jobs are reported as they happen, so
the plugin doesn't poll for them. The server offers them only in managed mode with
`COMPUTE_URL` and `COMPUTE_SERVICE_TOKEN` set, after the provider is registered with
`bun run compute:setup`; a self-hosted deployment uses the providers below.

Each sandbox reference carries its mode, provider, and account name
(`{ mode, provider, account, id }`). A reference from another mode or account fails with
`SandboxAccountError`. A rejected or missing credential is an error too. Gitterm never
falls back to another mode or account.

## Supported providers

GitTerm uses ComputeSDK's direct adapters for Daytona Cloud commands and pause/resume,
and for Boat pause, deletion, binary transfers, private previews and named snapshots.
These calls use the selected provider account without going through ComputeSDK's hosted
router. GitTerm handles ownership, expiry and preview credentials. Custom Daytona endpoints
use the native SDK when the two clients resolve different endpoints.

AWS is managed-only, because it
runs on private EC2 instances that only the deployment can reach.

| Provider  | managed | direct                             | Image                                    | Abandoned sandbox                                                                         | Previews                                                                 |
| --------- | ------- | ---------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| E2B       | Yes     | Yes                                | `base` template                          | Deleted at the lifetime (`onTimeout: kill`)                                               | Private (access header), or public if created so                         |
| Daytona   | Yes     | Yes                                | `node:22-bookworm-slim`                  | Deleted at the lifetime (`ttlMinutes`)                                                    | Private (access header), or public if created so                         |
| Vercel    | Yes     | Yes                                | `node24` runtime                         | Stopped at the timeout; files discarded                                                   | Public URL only; create with `publicPreviews`                            |
| Boat      | Yes     | Yes                                | Boat base (includes `opencode`, unused)  | Stopped and archived at the TTL; storage kept until destroyed                             | Private (`_port_auth` cookie)                                            |
| exe.dev   | Yes     | Yes, with `allowUnboundedLifetime` | `node:22-bookworm`                       | Never deleted by the provider                                                             | Private (VM key), ports 3000-9999                                        |
| Modal     | Yes     | Yes                                | `node:22-bookworm`                       | Deleted at the lifetime; cannot be paused                                                 | Private (connect-token cookie), any port                                 |
| Blaxel    | Yes     | Yes                                | `blaxel/ts-app` (Blaxel images only)     | Deleted at the lifetime; standby by itself when idle                                      | Private (`X-Blaxel-Preview-Token`)                                       |
| Namespace | Yes     | Yes                                | `node:22-bookworm`                       | Destroyed at its deadline; cannot be paused                                               | Public URL only                                                          |
| boxd      | Yes     | Yes                                | boxd Ubuntu 24.04 VM                     | Deleted at the lifetime (`deleteAfter`); hibernates on pause                              | Private (`Authorization: Bearer` machine token), or public if created so |
| InstaBox  | Yes     | Yes                                | InstaBox Debian Firecracker microVM      | Deleted at the lifetime (`deleteAfterSeconds`, up to 24 h); suspends on pause (Macs stop) | Private (`Authorization: Bearer` port token), or public if created so    |
| Railway   | Yes     | Yes, with `allowUnboundedLifetime` | `node:22-bookworm-slim` + command server | Never deleted by the provider                                                             | Private (command-server token); port 8080 reserved                       |
| AWS       | Yes     | No                                 | `node:24-bookworm` + command server      | Never deleted by the provider                                                             | Private (command-server token); port 39087 reserved                      |

In managed mode the Gitterm worker terminates every sandbox at its lifetime
(`autoTerminateAt`), whatever the provider does. In direct mode only the provider can
clean up after a crashed caller. For exe.dev and Railway, which never do, the account
must set `"allowUnboundedLifetime": true` to accept that a crash leaves the sandbox
running and billing. Otherwise creation is refused.

Railway, AWS and Google Cloud have no command API. A stock Node image runs a small Gitterm command
server as its start command; it is not an agent. It runs `sh -c`, reads and writes
files, and forwards preview requests carrying `x-gitterm-port`, all only for requests
with the `x-gitterm-token` header. The token is an HMAC of the provider credential (AWS and
Google Cloud: the deployment's internal API key) and the sandbox name. It is derived when needed and
never stored.

Provider limits that change behaviour:

- **Vercel:** five tags per sandbox, so the purpose and session labels may be dropped.
- **Boat:** no labels. Binary transfers use signed URLs under `/home/user` and `/tmp`.
- **exe.dev:** no labels, 30 s and 64 KB per API request, rate-limited per token. Commands over 30 s run detached and are polled; uploads go up as parts, 16 at a time.
- **Modal and Namespace:** no pause, so they run sandboxes only, never agent workspaces (no image supports them). An idle managed sandbox is terminated instead of paused (`pauseWorkspaceInternal`), and its provider timeout is the lifetime rather than the idle timeout. Their seeded provider rows are disabled; gitterm.dev doesn't enable them.
- **Blaxel:** an explicit pause requests standby and waits for confirmation. An idle sandbox enters standby automatically after about 15 seconds. Background jobs keep it awake until they finish. Its files live in memory (half the sandbox's memory). Plain registry images do not boot.
- **Namespace:** files move as base64 inside commands (64 KiB parts, 8 at a time), because its API has no file transfer.
- **boxd:** each machine is created isolated (`isolated: true`, SSH off) with `deleteAfter` on direct sandboxes (omitted on managed ones so paused workspaces aren't deleted). Pause hibernates to disk keeping memory and processes. Previews use subdomain proxies (`p<port>.<machine>.<domain>`); private previews mint a 24h `bxdm_` machine token (`Authorization: Bearer`, requires a member API key). Agent workspaces use public subdomain proxies protected by the workspace password because `Authorization: Bearer` collides with OpenCode/Pi Basic auth.
- **InstaBox:** Linux machines are Firecracker microVMs (4 vCPU, 8 GiB, 20 GiB `/data`, home `/data/home`); `vcpus`/`memMiB` need a paid InstaBox plan and `gpu` (such as `l4` or `l4:2`) picks a GPU. `macOS: true` leases a dedicated Apple Silicon Mac (24 GiB, 256 GiB disk, Xcode CLT, project in `/Users/Shared/gitterm`) on the Pro plan or higher, and needs `acceptMinimumLease: true` because each Mac is billed for at least 24 hours; stop and delete send `?now=true`, so a Mac stops or is deleted at once inside its lease (the 24-hour minimum charge is unchanged). Pause suspends a Linux VM with memory and processes; a Mac can't suspend, so it stops and keeps its files. `deleteAfterSeconds` caps the lifetime at 24 hours. Private previews publish the port and use its bearer token (returned only when created or rotated, so it is cached per port). Agent workspaces publish only the agent port publicly (protected by the workspace password); ports the user exposes stay private, as on boxd.
- **Boat and exe.dev:** the owning account is kept as a hash in the sandbox name, because there are no labels.

## Operations

Shared code lives in `@gitterm/sdk/sandbox` and is used by both the CLI and the OpenCode
plugin:

- Create, list (reconciled with the provider), and destroy, with the provider confirming deletion.
- Names: a new sandbox is named after its purpose unless given a name. Its repo goes in the
  `gitterm_repo` label, which the dashboard and `gitterm sandbox list` show next to the name.
  Managed sandboxes can be renamed (`rename`, `sandbox_rename`, `gitterm sandbox rename`); a rename
  made elsewhere reaches the local record on the next `get` or `list`. Direct accounts can't rename.
- Source sync: upload a snapshot of the checkout and verify it in the sandbox.
- Durable jobs: status, bounded logs paged by byte offset, and cancellation.
- Previews with a readiness check. Private previews also get an optional loopback proxy.
- Artifacts: download with hash verification, plus a separate apply step that refuses stale targets.

Every operation is built on a few provider primitives: run a short command, write a
file, read a file, and get a preview URL. Each provider implements them once, in
`packages/agent-runtime/src/sandbox/`. In direct mode they run locally with your
credential. In managed mode the same code runs on the server behind the `sandbox.*` API,
with the deployment's credential.

Managed sandboxes are stored as `sandbox:<provider>:<id>` handles. The provider lookup
used by the termination queue, idle reaper, restart, and activity keep-alive sends those
handles to the sandbox code, so the existing lifecycle applies unchanged.

### Jobs

`exec` starts a job and returns its id: `job_` followed by 20 hex characters. The job's
state lives in the sandbox under `~/.gitterm/jobs/<id>` (the provider's command user):

- the command
- the start and finish times
- the exit code
- cancel and timeout markers
- the process group id
- the combined output log

A new process, for example after a plugin restart, can reattach by id. The local record
also keeps the snapshot id and digest the job ran on.

- **A job is its process group.** The timeout watchdog and cancellation signal the whole group (`TERM`, then `KILL`). When the command exits, anything it left running in the background is stopped too, so nothing outlives the job or its deadline. Run long-lived servers in the foreground of their own job (as `preview` does). `processAlive` reports whether any non-zombie process of the group is still running, and cancel keeps signalling until the group is gone.
- **Statuses:** `running`, `succeeded`, `failed`, `timed_out`, `cancelled`, or `lost`. `lost` means the runner died without recording an exit, for example after the sandbox restarted.
- **Command failure vs provider failure:**
  - A non-zero exit is a `failed` job with its exit code.
  - A provider or API failure is a thrown `SandboxProviderError`, with code `auth`, `not_found`, `rate_limited`, `timeout`, or `provider`.
- **Model-visible output** is the last 8 KiB of the log by default. Earlier output is read with `offset`/`limit`.
- **Secrets in output:** each line of an `env` value with at least 4 characters is replaced with `[redacted]` inside the sandbox before output is stored. This also protects reads after a restart and paged reads. Shorter values or lines remain visible because replacing them would garble unrelated output. Local records keep only variable names.
- **Output sanitizing:** control characters and terminal escapes are stripped before output is returned.
- **Plugin output** is wrapped in an `untrusted` block that tells the model to treat it as data.
- **Background jobs in the plugin:** `sandbox_exec` returns when the job finishes, after `waitSeconds`, or at once with `background: true`. A job still running then is watched every 5 seconds. When it finishes, the plugin posts a `<sandbox-job>` message to the session with `session.synthetic`, the way OpenCode's background shell reports, so the agent is woken (or sees it at its next step) without polling, and the user can keep talking meanwhile. The TUI shows it as a notice. A job already seen finished through `sandbox_job`, or a destroyed sandbox, sends nothing. Watches live in the OpenCode process: after a restart, `sandbox_job` still reattaches but no message is sent.
- **Code mode:** the plugin's tools sit under the `gitterm` namespace (`tools.gitterm.sandbox_exec(...)`), with create, list, sync, exec, and job always listed. Create, sync, exec, job, and preview return structured values (ids, status, exit code, log tail), so a script can start several jobs with `Promise.allSettled` and branch on results without parsing text.

### Source snapshots

`captureSource()` reads the working tree as it is on disk:

- committed, staged, and unstaged changes
- non-ignored untracked files
- binary files and the executable bit
- symlinks

Tracked files deleted locally are absent from the snapshot and are deleted in the
sandbox if an earlier snapshot put them there. Git history and the conversation are not
uploaded.

Excluded and reported:

- secret-like names (`.env*` except examples, `.npmrc`, `.netrc`, `.pypirc`, keys, `*.pem`, `*.p12`, `*.pfx`, `*.key`, `credentials.json`)
- files containing private-key blocks
- paths matching the configured `exclude` globs
- submodules (gitlinks)

Unresolved merge conflicts are rejected. The default sync limit is 100 MiB before compression; users can raise it to 1024 MiB with `maxSourceMiB` in the sandbox settings.

The snapshot id is `snap_` plus the first 16 hex characters of a sha256 over the sorted
manifest (`kind sha256 path` per file). The upload is a tar.gz built in process. In the
sandbox it is extracted to a staging directory and every file is checked with
`sha256sum`. Only then is it copied into `~/project` and checked again. Ignored
build output from earlier runs (for example `node_modules`) stays in place. Syncs to
the same sandbox publish one at a time, so the checkout always matches one snapshot:
the one published last.

### Artifacts

`fetchArtifact(ref, path, { jobId })` downloads one file a job produced into
`$XDG_CACHE_HOME/gitterm/sandbox-artifacts/...`, outside the checkout. It compares the
download with a sha256 computed in the sandbox, refuses a download that does not match
(the file changed while it was read), and records the artifact with its job.
The limit is 64 MiB in direct mode and 32 MiB in managed mode; managed mode checks the
size before reading the file into server memory.

`applyArtifact(ref, { localPath, target })` writes a fetched file into the checkout the
producing job's snapshot came from. The baseline is that job's snapshot, not the latest
sync, so applying an old build cannot overwrite newer local work. It refuses when:

- the target changed locally since that snapshot, or appeared since then
- the target or any parent directory is a symlink or not a regular file or directory, so writes cannot escape the checkout
- the downloaded file changed since it was verified

The exact verified bytes are written, and the parent is checked again just before the
final rename. A replaced file keeps its permissions, so an executable script stays executable. Snapshot manifests are stored per checkout, so two checkouts with
identical content keep separate baselines.

### Previews

`preview()` optionally starts a server command as a job, then polls the port for up to
60 s. The provider edge answers 502 until something listens. The result also reports the
status of a request made without the access header.

- **Private (default where the provider allows it):** without the access header the provider answers 401 or 403 (E2B, Daytona, Boat, and the command server; see the provider table). Give it to tools through the loopback proxy (`startPreviewProxy`, the plugin's `localProxy`, or `gitterm sandbox preview --serve`), never to a model. Each preview gets its own hostname, `p-<random>.localhost` (browsers and Node resolve it to loopback), served from `/`, so root-relative assets and client-side routes work. Cookies are scoped by host, so the preview's cookies and its JavaScript never see those of other local apps or other previews, and the app's own cookie names keep working. Opening the returned URL exchanges its one-time token for an HttpOnly cookie; requests without it get 401, and requests for any other host (including plain `127.0.0.1`) get 421. Requests always go to the provider's host: a path that normalizes to `//other-host/...` cannot redirect the access headers. The proxy lasts as long as the process. It does not carry WebSockets.
- **Public:** chosen at creation (`publicPreviews`) and fixed for the sandbox's life, because E2B cannot change it later. It needs a separate approval, unless `"publicPreviews": true` in the settings makes every sandbox public (the setting is the approval). In direct mode E2B, Daytona, boxd, and InstaBox can do both; Vercel is always public, and Boat, exe.dev, Railway, and AWS are always private. Managed sandboxes do better; see below.

**Managed previews go through Gitterm.** For managed E2B, Daytona, Boat, exe.dev, Blaxel, boxd,
InstaBox, AWS, and Google Cloud sandboxes, Gitterm serves each preview at `https://<port>-<subdomain>.<domain>` and adds
the provider's access header itself, so the provider URL stays private. A sandbox created
with public previews gets URLs anyone can open; otherwise they open only for the owner
signed in to Gitterm in a browser. This works on Boat too, which has no public mode of its
own. The result still carries the direct provider access, for the loopback proxy and
browser automation. Managed Vercel and Railway previews work as in direct mode.
Preview URLs survive an idle pause and answer again once the sandbox resumes; if one
does not, open the preview again to refresh its route.

Closing the plugin closes its proxies only. Sandboxes and their preview servers keep
running until destroyed or until the sandbox's lifetime ends. In a sandbox without a
lifetime, a preview server stops after `maxJobMinutes`.

## Credentials

| Mode            | Where the credential lives                                                                                                                                         | Which process uses it                          | Who receives it          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------- | ------------------------ |
| direct (plugin) | Plugin options in `opencode.json(c)`. Write `"apiKey": "{env:E2B_API_KEY}"` or `"{file:~/.secrets/e2b}"`; OpenCode substitutes the value when it loads the config. | The OpenCode server process running the plugin | that provider's API only |
| direct (CLI)    | `~/.config/gitterm/sandbox.json`, with `apiKey` as an `{env:...}` or `{file:...}` reference that the SDK resolves. A literal key or `token` in it is refused.      | The `gitterm` process                          | that provider's API only |
| managed         | The deployment's provider config, encrypted in the Gitterm database. You hold only your Gitterm API token (CLI login or `GITTERM_API_TOKEN`).                      | The Gitterm API server                         | that provider's API only |

The following never contain credentials:

- **Local records** in `$XDG_STATE_HOME/gitterm/sandboxes` (default `~/.local/state/...`), mode 0600. They hold the sandbox reference, account name, project path, session id, snapshot id and digest, job commands and statuses, and the names (not values) of variables passed to jobs.
- **Snapshot manifests**, which hold paths and hashes only.
- **Archives, artifacts, logs, and tool results.**

Preview access headers stay in memory. Values from `secretEnv` are written to a 0600
file inside the sandbox for that job, never passed on a command line. A literal key typed
into `opencode.json` instead of `{env:...}` is your choice and lives in that file. Avoid
it.

## Charges, lifetime, and cleanup

**Direct.**

- The provider bills your account while the sandbox exists. Age is shown as wall-clock time.
- Where the provider can, the sandbox is created with its own deadline: E2B `onTimeout: "kill"`, Daytona `ttlMinutes`, Vercel `timeout` without persistence, and Boat `ttlSeconds` (which archives rather than deletes). See the provider table for exe.dev and Railway.
- E2B reconnects pass only the remaining time, so a reconnect cannot extend the deadline.
- A failure after the provider created the sandbox deletes it before the error returns.
- Direct sandboxes are listed only from the provider, with no central Gitterm inventory. Run `list` per account.

**Managed.**

- A sandbox is a `workspace` row on the disabled `sandbox` agent type (migrations `0044` and `0045`), with a `sandbox:<provider>:<id>` handle. It runs and is billed at the provider's default machine profile, or its smallest on a plan limited to the smallest size. The profile's provider options set the size at creation; on E2B each size is a template (`gitterm-sandbox`, `-sm`, `-lg`). **Release GitTerm** publishes them with the workspace templates. The seed points managed E2B sandboxes at `brightoginni123/gitterm-sandbox:<runtime major>`, which self-hosted installs can use from any E2B account.
- Creation checks plan entitlements, including which providers the plan may use, plus the run allowance and the workspace limit, which counts sandboxes too. The limit is checked under a per-user database lock together with the insert, so concurrent creates cannot exceed it. The same applies to ordinary workspace creation.
- A usage session runs while the sandbox is running.
- API calls count as activity. When idle, the sandbox is paused after the plan's idle timeout, by the provider where it supports idle stops and by the worker otherwise. A paused sandbox keeps its files on E2B, Daytona, Vercel (persistent snapshot), Boat, exe.dev, boxd, and InstaBox (a Linux one keeps its memory and processes too). On Railway and AWS a pause discards files and processes. Paused time is not billed as active. A paused sandbox resumes on its next use (sync, exec, job, preview, or artifact), or explicitly with `resume()` / `gitterm sandbox resume`, through the normal restart quota check. On Railway and AWS the resumed sandbox has no files: anything but a sync then fails with a request to sync again, and earlier jobs are gone.
- Provider lifecycle webhooks (E2B, Daytona, Railway, Boat) recognize sandbox handles, so a provider-initiated pause settles status and usage. For providers without webhooks, `get` asks the provider and settles a sandbox it paused or deleted.
- At `autoTerminateAt` (the requested lifetime) the worker terminates the sandbox whether or not anyone is connected. Termination deletes it at the provider and closes the usage session.

Explicit `destroy` checks with the provider afterwards and reports `terminated` only
when the provider confirms it. In managed mode, termination is queued before the provider
is called. If deletion fails, the sandbox reports `deleting` (`deleted: false`), the worker
retries from the queue, and calling `destroy` again retries immediately. Deletion counts
as done only when the provider reports the sandbox gone (polled for up to 30 s, since some
providers accept a deletion and finish it later); only then is the provider handle cleared.
When `get` finds that the provider deleted a sandbox on its own, billing stops but the
handle is kept and a confirmed cleanup is queued. Provider errors, such as a permission
failure, are never treated as a deletion.

## Configuration

The sandbox settings are the same for every agent. In OpenCode they go under `sandbox` in the
`@gitterm/opencode` plugin options; Pi's extension and the `gitterm sandbox` CLI (which the
`gitterm-sandbox` skill teaches Codex and Claude Code) read them from
`~/.config/gitterm/sandbox.json`. With no settings, sandboxes use the Gitterm login.

```jsonc
{
  "plugins": [
    {
      "package": "@gitterm/opencode",
      "options": {
        "sandbox": {
          // A single account can also sit here directly: "provider": "e2b", "apiKey": "...".
          "account": "e2b",
          "accounts": {
            "e2b": { "provider": "e2b", "apiKey": "{env:E2B_API_KEY}" },
            "gitterm": { "size": "medium" },
          },
          "limits": {
            "maxSandboxes": 2,
            "maxLifetimeMinutes": 60,
            "defaultLifetimeMinutes": 30,
            "maxJobMinutes": 30,
          },
          "exclude": ["fixtures/large/**"],
          "publicPreviews": false,
        },
      },
    },
  ],
  // Approve routine work once; keep public sharing denied.
  "permissions": [
    { "action": "gitterm.sandbox.provision", "resource": "e2b:e2b", "effect": "allow" },
    { "action": "gitterm.sandbox.exec", "resource": "e2b:*", "effect": "allow" },
    { "action": "gitterm.sandbox.public", "resource": "*", "effect": "deny" },
  ],
}
```

An account with `apiKey` is direct; one without is managed. A managed account without
`provider` uses the server's default: Gitterm's own sandboxes where the deployment runs them,
else its preferred provider, else its only one (`sandbox.providers` on the API).

The CLI reads the same shape from `~/.config/gitterm/sandbox.json` (or
`GITTERM_SANDBOX_CONFIG`). `apiKey` must be an `{env:...}` or `{file:...}` reference there;
the SDK resolves it the same way OpenCode does. `apiKeyEnv` still works but is deprecated.

### Machine size

The size is set per account, so only the user chooses it; the agent can't. `sandbox_list`
reports the selected account's size, so an agent that runs out of memory can tell the user
which setting to change. To keep a small and a large option, configure two accounts.

| Account             | Setting                                                                                                                                                          | Default                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `managed`           | `"size"`: `"small" \| "medium"` on gitterm.dev, or one of a self-hosted deployment's machine profile keys. Limited by the plan                                   | The plan's default profile                                |
| `direct` E2B        | `"template": "<template ID or name>"`. E2B fixes CPU and memory when the template is built (`e2b template build --cpu-count 4 --memory-mb 8192`).                | GitTerm's public copy of `base`: 4 vCPU, 8 GB             |
| `direct` Daytona    | `"resources": { "cpu": 4, "memory": 8, "disk": 10 }` (GiB), or `"snapshot"`, which carries its own size                                                          | 4 vCPU, 8 GiB, 10 GiB disk                                |
| `direct` Vercel     | `"vcpus": 8` (1 to 32 by Vercel plan, 2 GB of memory each)                                                                                                       | 4 vCPU                                                    |
| `direct` Boat       | `"size": "small" \| "default" \| "large"`                                                                                                                        | `default`                                                 |
| `direct` exe.dev    | `"cpu": 4, "memory": "8GB", "disk": "20GB"`                                                                                                                      | exe.dev's default                                         |
| `direct` Modal      | `"tokenId"` (`apiKey` is the token secret); `"cpu": 2, "memoryMiB": 4096`, `"gpu": "L4"`                                                                         | Grows as needed. A size you set is billed even while idle |
| `direct` Blaxel     | `"workspace"`; `"memory": 8192` (MB, one vCPU per 2 GB)                                                                                                          | 4096 MB, 2 vCPU                                           |
| `direct` Namespace  | `"vcpus": 4, "memoryMb": 8192, "arch": "arm64"`, `"region": "eu"`                                                                                                | 4 vCPU, 8192 MB, amd64                                    |
| `direct` boxd       | `"vcpu": 4` (or `"memory": "16G"`, 4 GiB per vCPU), `"region": "nyc"`, `"org"`, `"baseURL"`, `"snapshot"`                                                        | 4 vCPU, 16 GB, 100 GB disk                                |
| `direct` InstaBox   | `"vcpus": 8, "memMiB": 16384` (paid plans), `"gpu": "l4"`, `"macOS": true` with `"acceptMinimumLease": true`, `"template"`, `"snapshot"`, `"orgId"`, `"baseURL"` | 4 vCPU, 8 GiB, 20 GiB disk                                |
| `direct` ComputeSDK | `"size": "large"` (its own names, `small` to `3xlarge`), `"image"`, `"providerOrder"`                                                                            | 4 vCPU, 8 GB. With `image` alone, the provider decides    |
| `direct` Railway    | None: Railway applies your plan's limits                                                                                                                         |                                                           |

### Plugin permissions

| Action                      | Resource                    | Asked when                                                                                     |
| --------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------- |
| `gitterm.sandbox.provision` | `<account>:<provider>`      | Creating a sandbox                                                                             |
| `gitterm.sandbox.public`    | `<account>`                 | Creating with public previews. "Always" is not offered; the `publicPreviews` setting skips it. |
| `gitterm.sandbox.upload`    | `<account>:<checkout root>` | Syncing. The prompt lists modified, untracked, deleted, and excluded files.                    |
| `gitterm.sandbox.exec`      | `<account>:<sandbox id>`    | Running a command or starting a preview server. "Always" saves `<account>:*`.                  |
| `gitterm.sandbox.secret`    | variable names              | Passing local environment variables through `secretEnv`                                        |
| `gitterm.sandbox.browser`   | `<account>:<id>:<port>`     | Creating a loopback proxy for a private preview. "Always" saves `<account>:*`.                 |
| `gitterm.sandbox.apply`     | target path                 | Writing an artifact into the checkout. "Always" is not offered.                                |
| `gitterm.sandbox.snapshot`  | `<account>:<checkout root>` | Saving or deleting the checkout's setup snapshot                                               |

Listing sandboxes, reading jobs and logs, cancelling, downloading artifacts into the
staging directory, and destroying need no approval. A denied action stops before any
upload, provisioning, or local write.

### Setup snapshots

With `"snapshots": true` in the plugin options, the agent can save a sandbox as a **setup
snapshot** once a slow setup (dependencies, toolchains, services) works, and later sandboxes
start from it instead of redoing it. Off by default.

- **Providers:** E2B, Daytona, Vercel, Boat, Modal, boxd, and InstaBox (Linux and macOS), with your own key or as a managed account,
  and Gitterm's own sandboxes once the Compute service has its snapshot endpoints. exe.dev,
  Railway, and AWS can't snapshot, so the option is ignored there and the agent is never
  told about it. Saving pauses the sandbox briefly; on
  Vercel it stops the sandbox for good, and the agent is told to create a new one.
- **Managed accounts.** Snapshots are saved in the deployment's provider account and
  recorded in `sandbox_snapshot`, owned by your user. Plans limit how many you keep: Free 0,
  Pro 20, Growth 100 (legacy Starter 5); a self-hosted deployment without billing has no
  limit. Saves are counted under a per-user lock, so parallel saves can't pass it. Provider
  snapshot names are `gitterm-<id>`, never the label, so users can't collide. A sandbox
  started from a snapshot runs, and is billed, at the size the snapshot was saved at.
  API: `sandbox.saveSnapshot`, `sandbox.snapshots`, `sandbox.deleteSnapshot`, and
  `snapshotId` on `sandbox.create`.
- **Several per checkout.** Each snapshot has a short label (`deps`, `deps + postgres`) and
  the agent's note of what it set up. By default it is tied to the checkout it was made
  from: the provider name includes the checkout's folder name and a hash of its path, and
  the record keeps hashes of the root dependency files (lockfiles, `package.json`,
  `pyproject.toml`, `.nvmrc`, `Dockerfile`, and the like). With `forThisCheckout: false`
  it is a general setup offered to every checkout. Records live locally next to the
  sandbox records and hold no credentials.
- **What the agent is told.** The namespace description says the account keeps setup
  snapshots. `sandbox_create` and `sandbox_list` list the snapshots for this checkout (its
  own and general ones), which one the new sandbox started from, and which are out of date.
- **Choosing one.** `sandbox_create` starts from the newest snapshot tied to the checkout,
  takes another with `snapshot: "<id>"`, or starts clean with `snapshot: "none"`. A general
  snapshot is used only when the agent picks it.
- **Out of date.** When a dependency file changed, the snapshot is still usable (an install
  on top is faster than a clean one) and is flagged. Saving with `replace: "<id>"` saves
  the new one, then deletes the old one.
- **Deleting.** `sandbox_snapshot` with `action: "delete"` and a `snapshotId` removes it from
  the provider. The agent is told to do so when nothing needs it any more, or when sandboxes
  started from it fail where a clean one does not.
- **The user's own snapshot wins.** An account with `"snapshot": "<id>"` (E2B, Daytona,
  Vercel, Boat) starts every sandbox from it, and the agent gets no snapshot tool for that
  account.
- Snapshots stay in the provider account until deleted, after the sandbox is gone. Boat
  includes some saved snapshots in each plan and charges $0.056 a day for each one beyond
  that; with an empty wallet, saving fails. E2B publishes no snapshot storage price.
- Deleting a user keeps their `sandbox_snapshot` rows with no owner, so the provider
  snapshots can still be found and removed.

## Verification

```sh
# Unit and Docker-backed tests (no provider spend). The Docker suite runs twice: through
# `docker exec`, and through the command server that Railway, AWS and Google Cloud sandboxes use.
bun test packages/sdk/src/sandbox
GITTERM_SANDBOX_DOCKER_TESTS=1 bun test packages/sdk/src/sandbox/docker.test.ts

# Managed API against a disposable local database (provider faked).
URL=postgresql://postgres:password@localhost:5432/gitterm
ENABLE_USAGE_METERING=true DATABASE_URL=$URL SANDBOX_DATABASE_TEST_URL=$URL \
  bun test packages/api/src/routers/sandbox.integration.test.ts

# Live smoke test (billable). The settings file uses "apiKey": "{env:VAR}" / GITTERM_API_TOKEN, never literal keys.
GITTERM_SANDBOX_CONFIG=./sandbox.json bun run scripts/sandbox-smoke.ts --account <name> [--crash]
```

The smoke script creates an isolated fixture repository whose uncommitted edit changes
the test result. It also contains an untracked file, a deleted tracked file, a binary
file, and a `.env` with a sentinel value. Every sandbox the run created is destroyed in
`finally`, with the provider confirming; providers without labels are tracked by id. It
checks:

- that no agent runs and no model credential is present, and that no agent CLI is installed (Boat: reported, since its base image has one)
- the snapshot digest
- a non-zero exit, a timeout, and oversized output
- reattaching after a client restart, and cancelling
- the preview: rejected without the access header (401/403), or reported as an open URL on Vercel
- binary artifact hashes and secret redaction
- that the local checkout is unchanged
- deletion confirmed by the provider
- with `--crash`, that the provider deletes (Boat: archives) a sandbox whose creator was SIGKILLed. Skipped for providers that never clean up.

It ends with a scan for leaked keys in local state.
