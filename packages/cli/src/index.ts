#!/usr/bin/env node
import nodeModule from "node:module";
import pkg from "../package.json" with { type: "json" };

const loadAuth = () => import("./cmd/auth.js");
const loadAuto = () => import("./cmd/auto.js");
const loadCurrentWorkspace = () => import("./cmd/current-workspace.js");
const loadMove = () => import("./cmd/move.js");
const loadProject = () => import("./cmd/project.js");
const loadRun = () => import("./cmd/run.js");
const loadSandbox = () => import("./cmd/sandbox.js");
const loadWorkspace = () => import("./cmd/workspace.js");
const reportError = async (err: unknown) => (await import("./ui.js")).handleError(err);

const rawArgs = process.argv.slice(2);
const hasWorkspaceEnv = Boolean(
  process.env.WORKSPACE_API_URL || process.env.WORKSPACE_AUTH_TOKEN || process.env.WORKSPACE_ID,
);

// Fast paths avoid parsing yargs and the SDK for frequent invocations.
if (
  !hasWorkspaceEnv &&
  rawArgs.length === 1 &&
  (rawArgs[0] === "--version" || rawArgs[0] === "-v")
) {
  console.log(pkg.version);
  process.exit(0);
}

// Warm V8 bytecode cache for dynamically loaded command and SDK chunks on Node 22.8+.
try {
  nodeModule.enableCompileCache?.();
} catch {
  // Missing on older runtimes or unwritable cache directory.
}
if (
  !hasWorkspaceEnv &&
  rawArgs[0] === "auto-hook" &&
  (rawArgs.length === 1 || (rawArgs.length === 2 && !rawArgs[1]!.startsWith("-")))
) {
  await (await loadAuto()).runAutoHook(rawArgs[1]);
  process.exit(0);
}

const [{ default: yargs }, { hideBin }, { SENT_BECAUSE, splitRunArguments }, sdk] =
  await Promise.all([
    import("yargs"),
    import("yargs/helpers"),
    import("./run-setup.js"),
    import("@gitterm/sdk"),
  ]);
const { DEFAULT_GITTERM_SERVER_URL, getWorkspaceEnvironment } = sdk;

const jsonOption = {
  json: {
    type: "boolean" as const,
    description: "Output machine-readable JSON",
    default: false,
  },
};

const sandboxOptions = {
  ...jsonOption,
  account: { type: "string" as const, description: "Sandbox account from the settings file" },
};
/** The checkout a sandbox command works on, and the agent session it runs for. */
const checkoutOption = {
  dir: { type: "string" as const, description: "Checkout directory (default: cwd)" },
};
const sessionOption = {
  session: {
    type: "string" as const,
    description: "The agent session this is for, saved with the sandbox and its jobs",
  },
};
const yesOption = {
  yes: { alias: "y", type: "boolean" as const, description: "Approve without prompting" },
};
/** Approve, and stop asking for creating, syncing and applying in this project. */
const alwaysOption = {
  always: {
    type: "boolean" as const,
    description: "Approve, and stop asking for this in this project (on this computer)",
  },
  everywhere: {
    type: "boolean" as const,
    description: "Approve, and stop asking for this in every project on this computer",
  },
};
const machineOption = {
  machine: {
    type: "string" as const,
    description: "small, medium, large or another from `gitterm sandbox machines`",
  },
};
const runOptions = {
  ...machineOption,
  timeout: { type: "number" as const, description: "Minutes before it is stopped (default 30)" },
  install: {
    type: "boolean" as const,
    default: true,
    description: "Install the project's dependencies first (--no-install skips it)",
  },
  account: { type: "string" as const, description: "Sandbox account from the settings file" },
  dir: { type: "string" as const, description: "Where to run it (default: cwd)" },
  "or-local": {
    choices: Object.keys(SENT_BECAUSE) as (keyof typeof SENT_BECAUSE)[],
    description: "Why it was sent by itself. Never asks, and runs it here when it can't be sent",
  },
  ...sessionOption,
  ...yesOption,
  ...alwaysOption,
};

const { own, command: commandToRun } = splitRunArguments(hideBin(process.argv));
/** Left out in a terminal, the user picks one. */
const pickedId = { type: "string" as const, description: "Picked from a list when left out" };

const cli = yargs(own).scriptName("gitterm").usage("$0 <command> [options]");

let workspaceEnvironment = null;
try {
  workspaceEnvironment = getWorkspaceEnvironment();
} catch (error) {
  await reportError(error);
}

if (workspaceEnvironment) {
  cli
    .command("workspace", "Inspect this workspace", (workspace) =>
      workspace
        .command(
          "info",
          "Show this workspace",
          (builder) => builder.options(jsonOption),
          async (argv) =>
            (await loadCurrentWorkspace()).runCurrentWorkspaceInfo({ json: argv.json }),
        )
        .command(
          "rename <activity..>",
          "Title this workspace with a short activity unless you named it yourself",
          (builder) =>
            builder
              .positional("activity", {
                type: "string",
                array: true,
                demandOption: true,
                description: "What the agent is doing, e.g. 'fix login redirect'",
              })
              .options(jsonOption),
          async (argv) =>
            (await loadCurrentWorkspace()).runCurrentWorkspaceRename({
              activity: (argv.activity as string[]).join(" "),
              json: argv.json,
            }),
        )
        .demandCommand(1, "Please specify a workspace command")
        .strict(),
    )
    .command(["ports", "port"], "Manage ports for this workspace", (ports) =>
      ports
        .command(
          "list",
          "List open ports",
          (builder) => builder.options(jsonOption),
          async (argv) => (await loadCurrentWorkspace()).runPortList({ json: argv.json }),
        )
        .command(
          "open <port>",
          "Open a port",
          (builder) =>
            builder
              .positional("port", { type: "number", demandOption: true })
              .option("name", { type: "string", description: "Display name" })
              .option("public", {
                type: "boolean",
                description: "Allow anyone with the URL to reach the port (default: private)",
              })
              .options(jsonOption),
          async (argv) =>
            (await loadCurrentWorkspace()).runPortOpen({
              port: argv.port,
              name: argv.name,
              visibility:
                argv.public === undefined ? undefined : argv.public ? "public" : "private",
              json: argv.json,
            }),
        )
        .command(
          "visibility <port> <visibility>",
          "Make a port private (owner only) or public (anyone with the URL)",
          (builder) =>
            builder
              .positional("port", { type: "number", demandOption: true })
              .positional("visibility", {
                choices: ["private", "public"] as const,
                demandOption: true,
              })
              .options(jsonOption),
          async (argv) =>
            (await loadCurrentWorkspace()).runPortVisibility({
              port: argv.port,
              visibility: argv.visibility,
              json: argv.json,
            }),
        )
        .command(
          "close <port>",
          "Close a port",
          (builder) =>
            builder.positional("port", { type: "number", demandOption: true }).options(jsonOption),
          async (argv) =>
            (await loadCurrentWorkspace()).runPortClose({ port: argv.port, json: argv.json }),
        )
        .demandCommand(1, "Please specify a port command")
        .strict(),
    );
} else {
  cli
    .command(
      "login",
      "Sign in via device-code flow",
      (builder) =>
        builder.option("server", {
          alias: "s",
          type: "string",
          description: "Server base URL",
          default: DEFAULT_GITTERM_SERVER_URL,
        }),
      async (argv) => {
        await (await loadAuth()).runLogin({ serverUrl: argv.server }).catch(reportError);
      },
    )
    .command(
      "logout",
      "Clear saved credentials",
      () => {},
      async () => {
        await (await loadAuth()).runLogout().catch(reportError);
      },
    )
    .command("auth", "Manage authentication", (auth) =>
      auth
        .command(
          "status",
          "Show the logged-in account",
          (builder) => builder.options(jsonOption),
          async (argv) => {
            await (await loadAuth()).runAuthStatus({ json: argv.json });
          },
        )
        .demandCommand(1, "Please specify an auth command")
        .strict(),
    )
    .command(
      "run",
      "Run a command on another machine: gitterm run [options] -- npm test",
      (b) =>
        b
          .usage(
            'gitterm run [options] -- <command>\n\nSends this checkout, uncommitted changes included, to a sandbox and runs the command there. Quote it to use && or pipes there: gitterm run -- "npm run build && npm test"',
          )
          .options(runOptions),
      async (argv) => (await loadRun()).runCommand({ ...argv, command: commandToRun }),
    )
    .command(
      "upgrade",
      "Update GitTerm and refresh agent integrations",
      () => {},
      async () => (await loadMove()).runUpgrade(),
    )
    .command(
      "setup",
      "Set up your agents to move sessions to GitTerm, and sign in",
      (b) =>
        b.options({
          ...jsonOption,
          yes: {
            type: "boolean",
            default: false,
            description: "Set up every agent found without asking, and skip sign-in",
          },
        }),
      async (argv) => (await loadMove()).runSetup(argv),
    )
    .command(
      "move [message]",
      "Move an agent's session (this one, from inside it) and its checkout to a new workspace",
      (b) =>
        b
          .positional("message", {
            type: "string",
            describe: "What the cloud agent should do next",
          })
          .options({
            ...jsonOption,
            agent: {
              type: "string",
              description: "The session's agent (default: the one running this)",
            },
            session: {
              type: "string",
              description: "Session to move (default: the one running this)",
            },
            changes: {
              type: "boolean",
              default: true,
              description: "Bring uncommitted changes (--no-changes leaves them here)",
            },
            provider: {
              type: "string",
              description:
                "Provider (e2b, daytona, vercel, boat, exedev, modal, blaxel, namespace, boxd, instabox, gitterm)",
            },
            connection: {
              type: "array",
              string: true,
              description: "Connections to attach, e.g. github",
            },
            "default-connections": {
              type: "boolean",
              default: true,
              description:
                "Attach your default connections too (--no-default-connections leaves them off)",
            },
          }),
      async (argv) => (await loadMove()).runMove(argv),
    )
    .command(
      "return [workspaceId]",
      "Bring a moved session back: the cloud's commits, changes and conversation",
      (b) =>
        b.positional("workspaceId", { type: "string" }).options({
          ...jsonOption,
          session: {
            type: "string",
            description: "The local session to bring back (default: this one, or the only one)",
          },
          force: {
            type: "boolean",
            default: false,
            description: "Replace local work made since the move (it is kept)",
          },
          end: {
            choices: ["pause", "delete", "keep"] as const,
            default: "pause" as const,
            description: "What happens to the workspace afterwards",
          },
          message: { type: "string", description: "What the local agent should do next" },
          detached: { type: "boolean", hidden: true, default: false },
        }),
      async (argv) => (await loadMove()).runReturn(argv),
    )
    .command(
      "moves",
      "List sessions from this machine that are in the cloud",
      (b) => b.options(jsonOption),
      async (argv) => (await loadMove()).runMoves(argv),
    )
    .command("t3", "T3 Code extras", (t3) =>
      t3
        .command(
          "link",
          "Create a workspace for this repository and link it to T3 Code, to move threads or delegate tasks to",
          (b) =>
            b.options({
              ...jsonOption,
              repo: {
                type: "string",
                description:
                  "Repository URL (default: this checkout's origin). --no-repo: a workspace with no checkout",
              },
              ref: { type: "string", description: "Branch to check out" },
              name: {
                type: "string",
                description: 'Name in T3 Code and GitTerm (default: "<project> · GitTerm")',
              },
              access: {
                choices: [
                  "read-only",
                  "approval-required",
                  "auto-accept-edits",
                  "auto",
                  "full-access",
                ] as const,
                default: "full-access",
                description: "The most agents here may do there",
              },
              provider: {
                type: "string",
                description:
                  "Provider (e2b, daytona, vercel, boat, exedev, modal, blaxel, namespace, boxd, instabox, gitterm)",
              },
              connection: {
                type: "array",
                string: true,
                description: "Connections to attach, e.g. github",
              },
              "default-connections": {
                type: "boolean",
                default: true,
                description:
                  "Attach your default connections too (--no-default-connections leaves them off)",
              },
            }),
          async (argv) => (await loadMove()).runT3Link(argv),
        )
        .command(
          "return [workspaceId]",
          "Let a workspace reach this machine's T3 Code, to move threads back",
          (b) => b.positional("workspaceId", { type: "string" }),
          async (argv) => (await loadMove()).runT3Return(argv),
        )
        .command(
          "unlink [workspaceId]",
          "Unlink a workspace from T3 Code and delete it",
          (b) =>
            b.positional("workspaceId", { type: "string" }).options({
              ...jsonOption,
              pause: { type: "boolean", description: "Pause instead of deleting" },
            }),
          async (argv) => (await loadMove()).runT3Unlink(argv),
        )
        .demandCommand(1, "Please specify a t3 command")
        .strict(),
    )
    .command(
      "auto-hook [input]",
      false,
      (b) => b.positional("input", { type: "string" }),
      async (argv) => (await loadAuto()).runAutoHook(argv.input),
    )
    .command("project", "Turn sandboxes or cloud moves on or off for this project", (project) =>
      project
        .command(
          ["status", "$0"],
          "Show what this project allows",
          (b) => b.options(jsonOption),
          async (argv) => (await loadProject()).runProjectStatus(argv),
        )
        .command(
          "disable <feature>",
          "Turn sandboxes, cloud moves, or all of GitTerm off for this project",
          (b) =>
            b
              .positional("feature", {
                choices: ["sandbox", "cloud", "all"] as const,
                demandOption: true,
              })
              .options(jsonOption),
          async (argv) => (await loadProject()).runProjectSet({ ...argv, on: false }),
        )
        .command(
          "enable <feature>",
          "Turn sandboxes, cloud moves, or all of GitTerm back on for this project",
          (b) =>
            b
              .positional("feature", {
                choices: ["sandbox", "cloud", "all"] as const,
                demandOption: true,
              })
              .options(jsonOption),
          async (argv) => (await loadProject()).runProjectSet({ ...argv, on: true }),
        )
        .command(
          "reset",
          "Forget this project's settings: everything on, and sandbox steps ask again",
          (b) => b.options(jsonOption),
          async (argv) => (await loadProject()).runProjectReset(argv),
        )
        .strict(),
    )
    .command(["sandbox", "sb"], "Run commands in remote sandboxes (no remote agent)", (sandbox) =>
      sandbox
        .options(sandboxOptions)
        .command(
          "setup",
          "Choose where sandboxes run: your Gitterm account or your own provider account",
          (b) => b,
          async () => (await loadSandbox()).runSandboxSetup(),
        )
        .command(
          "account",
          "Show the selected mode, account, and who is charged",
          (b) => b.options(sandboxOptions),
          async (argv) => (await loadSandbox()).runSandboxAccount(argv),
        )
        .command(
          "machines",
          "List the machines this account can start",
          (b) => b.options(sandboxOptions),
          async (argv) => (await loadSandbox()).runSandboxMachines(argv),
        )
        .command(
          "limit [amount]",
          "Show or set the dollars a month approved sandboxes may use without asking, or off",
          (b) => b.positional("amount", { type: "string" }).options(sandboxOptions),
          async (argv) => (await loadSandbox()).runSandboxLimit(argv),
        )
        .command(
          "auto [state]",
          "Show or set whether your agents' tests and checks go to a sandbox when this computer is busy or its disk is nearly full",
          (b) =>
            b
              .positional("state", { choices: ["on", "off"] as const })
              .options({ ...sandboxOptions, ...yesOption }),
          async (argv) => (await loadAuto()).runSandboxAuto(argv),
        )
        .command(
          "run",
          "The same as `gitterm run`",
          (b) => b.options(runOptions),
          async (argv) => (await loadRun()).runCommand({ ...argv, command: commandToRun }),
        )
        .command(
          "create",
          "Create a billable sandbox",
          (b) =>
            b.options({
              name: { type: "string" },
              purpose: {
                type: "string",
                description: "Why it exists, e.g. 'run integration tests'",
              },
              ...machineOption,
              lifetime: {
                type: "number",
                description:
                  "Minutes the sandbox lives (what happens then depends on the provider)",
              },
              public: { type: "boolean", description: "Public previews (fixed at creation)" },
              snapshot: {
                type: "string",
                description:
                  "Setup snapshot to start from, or 'none' (default: the newest for this checkout)",
              },
              ...checkoutOption,
              ...sessionOption,
              ...yesOption,
              ...alwaysOption,
            }),
          async (argv) => (await loadSandbox()).runSandboxCreate(argv),
        )
        .command(
          "list",
          "List live sandboxes for the account",
          (b) => b.options(sandboxOptions),
          async (argv) => (await loadSandbox()).runSandboxList(argv),
        )
        .command(
          "sync <sandboxId>",
          "Upload the current checkout (including uncommitted changes)",
          (b) =>
            b
              .positional("sandboxId", { type: "string", demandOption: true })
              .options({ ...checkoutOption, ...yesOption, ...alwaysOption }),
          async (argv) => (await loadSandbox()).runSandboxSync(argv),
        )
        .command(
          "exec <sandboxId> <command>",
          "Run a command as a durable job",
          (b) =>
            b
              .positional("sandboxId", { type: "string", demandOption: true })
              .positional("command", { type: "string", demandOption: true })
              .options({
                cwd: {
                  type: "string",
                  description: "Relative to the synced project directory, or absolute",
                },
                timeout: { type: "number", description: "Minutes before the job is killed" },
                wait: {
                  type: "number",
                  description: "Seconds to wait for completion (default 60)",
                },
                background: {
                  type: "boolean",
                  description: "Return at once; read the job later with `gitterm sandbox job`",
                },
                "secret-env": {
                  type: "string",
                  array: true,
                  description: "A local environment variable to pass (needs approval)",
                },
                ...checkoutOption,
                ...sessionOption,
                ...yesOption,
              }),
          async (argv) => (await loadSandbox()).runSandboxExec(argv),
        )
        .command(
          "job <sandboxId> <jobId>",
          "Show job status and output",
          (b) =>
            b
              .positional("sandboxId", { type: "string", demandOption: true })
              .positional("jobId", { type: "string", demandOption: true })
              .options({
                offset: { type: "number" },
                limit: { type: "number" },
                wait: { type: "number", description: "Seconds to wait for completion" },
                ...checkoutOption,
              }),
          async (argv) => (await loadSandbox()).runSandboxJob(argv),
        )
        .command(
          "cancel <sandboxId> <jobId>",
          "Cancel a running job",
          (b) =>
            b
              .positional("sandboxId", { type: "string", demandOption: true })
              .positional("jobId", { type: "string", demandOption: true })
              .options(checkoutOption),
          async (argv) => (await loadSandbox()).runSandboxCancel(argv),
        )
        .command(
          "preview <sandboxId> <port>",
          "Wait for a port to answer and print its URL",
          (b) =>
            b
              .positional("sandboxId", { type: "string", demandOption: true })
              .positional("port", { type: "number", demandOption: true })
              .options({
                command: { type: "string", description: "Server command to start first" },
                name: {
                  type: "string",
                  description:
                    "Short name shown for this preview, e.g. 'Web app' (blank removes it)",
                },
                cwd: { type: "string", description: "Where the server command runs" },
                public: {
                  type: "boolean",
                  description:
                    "Make this port public (needs approval), or private again with --no-public",
                },
                serve: {
                  type: "boolean",
                  description: "Serve a private preview on a loopback URL",
                },
                ...checkoutOption,
                ...yesOption,
              }),
          async (argv) => (await loadSandbox()).runSandboxPreview(argv),
        )
        .command(
          "artifact <sandboxId> <jobId> <path>",
          "Download a file a job produced into a local staging directory",
          (b) =>
            b
              .positional("sandboxId", { type: "string", demandOption: true })
              .positional("jobId", { type: "string", demandOption: true })
              .positional("path", { type: "string", demandOption: true })
              .options(checkoutOption),
          async (argv) => (await loadSandbox()).runSandboxArtifact(argv),
        )
        .command(
          "apply <sandboxId> <artifact> <target>",
          "Copy a downloaded artifact into its job's checkout (refuses stale targets)",
          (b) =>
            b
              .positional("sandboxId", { type: "string", demandOption: true })
              .positional("artifact", { type: "string", demandOption: true })
              .positional("target", { type: "string", demandOption: true })
              .options({ ...yesOption, ...alwaysOption }),
          async (argv) => (await loadSandbox()).runSandboxApply(argv),
        )
        .command(
          "resume [sandboxId]",
          "Resume a paused sandbox",
          (b) => b.positional("sandboxId", pickedId).options(checkoutOption),
          async (argv) => (await loadSandbox()).runSandboxResume(argv),
        )
        .command(
          "pause [sandboxId]",
          "Pause a running sandbox; its files are kept",
          (b) => b.positional("sandboxId", pickedId),
          async (argv) => (await loadSandbox()).runSandboxPause(argv),
        )
        .command(
          "rename <sandboxId> [activity..]",
          "Rename a managed sandbox to a short activity, or to --name",
          (b) =>
            b
              .positional("sandboxId", { type: "string", demandOption: true })
              .positional("activity", {
                type: "string",
                array: true,
                description: "What it is for now, e.g. 'run integration tests'",
              })
              .options({
                name: { type: "string", description: "Use this name as given" },
              }),
          async (argv) =>
            (await loadSandbox()).runSandboxRename({
              ...argv,
              activity:
                Array.isArray(argv.activity) && argv.activity.length > 0
                  ? argv.activity.join(" ")
                  : undefined,
            }),
        )
        .command("snapshot", "Setup snapshots new sandboxes can start from", (snapshot) =>
          snapshot
            .command(
              "list",
              "List the setup snapshots for this checkout",
              (b) => b.options(checkoutOption),
              async (argv) => (await loadSandbox()).runSandboxSnapshotList(argv),
            )
            .command(
              "save <sandboxId>",
              "Save a sandbox's setup as a snapshot",
              (b) =>
                b.positional("sandboxId", { type: "string", demandOption: true }).options({
                  label: {
                    type: "string",
                    demandOption: true,
                    description: "What it holds, e.g. 'deps + postgres'",
                  },
                  note: { type: "string", description: "What is set up in it" },
                  "any-project": {
                    type: "boolean",
                    description: "Offer it to every checkout, not only this one",
                  },
                  replace: { type: "string", description: "A snapshot this one replaces" },
                  ...checkoutOption,
                }),
              async (argv) => (await loadSandbox()).runSandboxSnapshotSave(argv),
            )
            .command(
              "delete <snapshotId>",
              "Delete a setup snapshot",
              (b) => b.positional("snapshotId", { type: "string", demandOption: true }),
              async (argv) => (await loadSandbox()).runSandboxSnapshotDelete(argv),
            )
            .demandCommand(1, "Please specify a snapshot command")
            .strict(),
        )
        .command(
          "delete [sandboxId]",
          "Delete a sandbox permanently",
          (b) => b.positional("sandboxId", pickedId).options(yesOption),
          async (argv) => (await loadSandbox()).runSandboxDelete(argv),
        )
        .command(
          // The old name, which Pi extensions and skills people already installed still call.
          "destroy [sandboxId]",
          false,
          (b) => b.positional("sandboxId", pickedId).options(yesOption),
          async (argv) => (await loadSandbox()).runSandboxDelete(argv),
        )
        .demandCommand(1, "Please specify a sandbox command")
        .strict(),
    )
    .command(["workspace", "ws"], "Manage workspaces", (workspace) =>
      workspace
        .command(
          "list",
          "List your workspaces",
          (builder) =>
            builder.options(jsonOption).options({
              status: {
                type: "string",
                choices: ["active", "all", "terminated"] as const,
                description: "Filter by workspace status",
                default: "active",
              },
              limit: {
                type: "number",
                description: "Maximum number of workspaces to return",
              },
            }),
          async (argv) => {
            await (
              await loadWorkspace()
            ).runWorkspaceList({
              json: argv.json,
              status: argv.status,
              limit: argv.limit,
            });
          },
        )
        .command(
          "get [workspaceId]",
          "Show details for a workspace",
          (builder) => builder.positional("workspaceId", pickedId).options(jsonOption),
          async (argv) => {
            await (
              await loadWorkspace()
            ).runWorkspaceGet({
              json: argv.json,
              workspaceId: argv.workspaceId,
            });
          },
        )
        .command(
          "pause [workspaceId]",
          "Pause a running workspace",
          (builder) => builder.positional("workspaceId", pickedId).options(jsonOption),
          async (argv) => {
            await (
              await loadWorkspace()
            ).runWorkspacePause({
              json: argv.json,
              workspaceId: argv.workspaceId,
            });
          },
        )
        .command(
          "resume [workspaceId]",
          "Resume a paused workspace",
          (builder) =>
            builder
              .positional("workspaceId", pickedId)
              .option("from-disk", {
                type: "boolean",
                description:
                  "Start from saved disk without restoring processes or unflushed writes",
              })
              .options(jsonOption),
          async (argv) => {
            await (
              await loadWorkspace()
            ).runWorkspaceRestart({
              json: argv.json,
              workspaceId: argv.workspaceId,
              fromDisk: argv.fromDisk,
            });
          },
        )
        .command(
          "delete [workspaceId]",
          "Delete a workspace permanently",
          (builder) =>
            builder.positional("workspaceId", pickedId).options(jsonOption).option("yes", {
              alias: "y",
              type: "boolean",
              description: "Skip the confirmation prompt",
              default: false,
            }),
          async (argv) => {
            await (
              await loadWorkspace()
            ).runWorkspaceTerminate({
              json: argv.json,
              workspaceId: argv.workspaceId,
              yes: argv.yes,
            });
          },
        )
        .demandCommand(1, "Please specify a workspace command")
        .strict(),
    );
}

cli
  .demandCommand(1, "Please specify a command")
  .help()
  .alias("help", "h")
  .version(pkg.version)
  .alias("version", "v")
  .wrap(Math.min(100, process.stdout.columns ?? 100))
  .strict()
  .parse();
