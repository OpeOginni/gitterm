import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { assertProjectAllows, createGittermClient, DEFAULT_GITTERM_SERVER_URL } from "@gitterm/sdk";
import { loadSandboxSettingsFile } from "@gitterm/sdk/sandbox";
import chalk from "chalk";
import { checkoutRoot, git, repositoryUrl } from "@gitterm/move/checkout/snapshot";
import { AGENTS, agentByKey, currentSession } from "@gitterm/move/agents/index";
import { openReturn, pairEnvironment, t3Binary, unpairEnvironment } from "@gitterm/move/agents/t3";
import { moveToCloud, returnFromCloud } from "@gitterm/move/flows";
import { gittermCloud } from "@gitterm/move/gitterm";
import { localMachine } from "@gitterm/move/machine";
import { loadRecords, type MoveRecord } from "@gitterm/move/records";
import { installSkill } from "../move/skill.js";
import {
  choose,
  chooseMany,
  confirm,
  handleError,
  printJson,
  startSpinner,
  success,
  warn,
} from "../ui.js";
import pkg from "../../package.json" with { type: "json" };
import { signIn } from "./auth.js";
import { askToRunWithoutAsking, setUpOwnProvider } from "./sandbox.js";

type JsonArgs = { json?: boolean };

/** Progress on stderr, so an agent reading stdout gets only the result. */
function progressReporter(json?: boolean) {
  const spin = startSpinner("Starting", json);
  return {
    progress: (message: string) => {
      if (spin) spin.text = message;
      else if (!json) console.error(chalk.dim(`… ${message}`));
    },
    stop: () => spin?.stop(),
  };
}

const INSTALL_CLI = "npm install -g @gitterm/cli@latest";

/** A `gitterm` on PATH that outlives this run: npx and bunx put their temporary copy there too. */
export function onPath() {
  const names = process.platform === "win32" ? ["gitterm.cmd", "gitterm.exe"] : ["gitterm"];
  return (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter((dir) => dir && !/[\\/]_npx[\\/]|bunx-/.test(dir))
    .flatMap((dir) => names.map((name) => path.join(dir, name)))
    .find((file) => existsSync(file));
}

const windows = process.platform === "win32";

/** Runs a command file; Windows needs a shell for .cmd files, and quotes for paths with spaces. */
function run(file: string, args: string[], options: { inherit?: boolean } = {}) {
  return spawnSync(windows ? `"${file}"` : file, args, {
    encoding: "utf8",
    stdio: options.inherit ? "inherit" : "pipe",
    shell: windows,
  });
}

/** A file's real path: npm's command is a link (or a .cmd shim) into its package. */
function realpath(file: string) {
  try {
    return realpathSync.native(file);
  } catch {
    return file;
  }
}

/** The installed command's version, when it is older than this run's. */
function olderVersion(file: string) {
  const installed = run(file, ["--version"]).stdout?.trim();
  return installed && pkg.version.localeCompare(installed, undefined, { numeric: true }) > 0
    ? installed
    : undefined;
}

/**
 * Installs the CLI globally with npm and returns npm's copy; on failure (often a global folder
 * only root can write) says how. Warns when another copy on PATH would still run instead.
 */
function installCli() {
  const [command, ...args] = INSTALL_CLI.split(" ");
  if (run(command!, args, { inherit: true }).status !== 0) {
    warn(`Could not install the gitterm command. Run \`${INSTALL_CLI}\` yourself.`);
    return undefined;
  }
  success("Installed the gitterm command.");
  const prefix = run("npm", ["prefix", "-g"]).stdout?.trim();
  const installed = prefix
    ? path.join(windows ? prefix : path.join(prefix, "bin"), windows ? "gitterm.cmd" : "gitterm")
    : undefined;
  const first = onPath();
  if (!first) warn("npm's global bin directory is not on PATH, so `gitterm` won't run yet.");
  else if (installed && realpath(first) !== realpath(installed))
    warn(
      `\`gitterm\` still runs ${first}, which comes before npm's copy on PATH. Remove it, or update it with the tool that installed it.`,
    );
  return installed && existsSync(installed) ? installed : first;
}

/** Updates the CLI, then refreshes agent integrations with the new version's setup. */
export function runUpgrade() {
  const command = installCli();
  if (!command) {
    process.exitCode = 1;
    return;
  }
  const result = run(command, ["setup", "--yes"], { inherit: true });
  if (result.error) warn(result.error.message);
  process.exitCode = result.status ?? 1;
}

export async function runSetup(args: JsonArgs & { yes?: boolean }) {
  try {
    const ask = Boolean(process.stdin.isTTY) && !args.json && !args.yes;
    const local = localMachine();
    const agents: Array<{
      key: string;
      label: string;
      setUp: boolean;
      changes: string[];
      warnings: string[];
    }> = [];
    const found = [];
    for (const agent of AGENTS) if (await agent.installed()) found.push(agent);
    const all = found.map((_, i) => i);
    const picked =
      ask && found.length
        ? await chooseMany(
            "Which agents should GitTerm set up?",
            found.map((agent) => agent.label),
            all,
          )
        : all;
    for (const [i, agent] of found.entries()) {
      const entry = {
        key: agent.key,
        label: agent.label,
        setUp: false,
        changes: [] as string[],
        warnings: [] as string[],
      };
      agents.push(entry);
      if (!picked.includes(i)) continue;
      const spin = startSpinner(`Setting up ${agent.label}…`, args.json);
      try {
        const result = await agent.setup?.(local);
        entry.changes = result?.changes ?? [];
        entry.warnings = result?.warnings ?? [];
        entry.setUp = true;
      } catch (error) {
        entry.changes = [
          `Could not set up ${agent.label}: ${error instanceof Error ? error.message : String(error)}`,
        ];
      }
      spin?.stop();
      if (!args.json) {
        for (const change of entry.changes) (entry.setUp ? success : warn)(change);
        for (const warning of entry.warnings) warn(warning);
      }
    }
    const skills = await installSkill();
    if (!args.json)
      success(
        "Installed the gitterm-cloud and gitterm-sandbox skills for agents that read skills.",
      );
    const installed = onPath();
    const older = installed && olderVersion(installed);
    if (
      ask &&
      (installed
        ? older &&
          (await confirm(`Update the gitterm command from ${older} to ${pkg.version}?`, true))
        : await confirm(`Install the gitterm command? (${INSTALL_CLI})`, true))
    )
      installCli();

    let signedIn = await Promise.resolve()
      .then(() => createGittermClient().auth.status())
      .then((status) => status.email)
      .catch(() => undefined);
    if (
      !signedIn &&
      ask &&
      (await confirm(
        "Sign in to GitTerm now? New here? Create a free account on the same page.",
        true,
      ))
    )
      signedIn = (await signIn(DEFAULT_GITTERM_SERVER_URL)) ?? "your account";
    // Signed in, sandboxes run on the GitTerm plan; the user can pick their own provider instead.
    const sandboxSettings = (() => {
      try {
        return loadSandboxSettingsFile();
      } catch {
        return {};
      }
    })();
    if (
      ask &&
      !sandboxSettings &&
      (await confirm(
        signedIn
          ? "Run sandboxes on your own provider account (E2B, Daytona, Vercel, Boat, exe.dev, Modal, Blaxel, Namespace, boxd, InstaBox) instead of your GitTerm plan?"
          : "Set up sandboxes on your own provider account (E2B, Daytona, Vercel, Boat, exe.dev, Modal, Blaxel, Namespace, boxd, InstaBox)?",
      ))
    )
      await setUpOwnProvider();
    if (ask) await askToRunWithoutAsking();
    if (args.json) return printJson({ agents, skills, signedIn: signedIn ?? null });

    if (signedIn) success(`Signed in to GitTerm as ${signedIn}.`);
    else console.log(chalk.yellow("Not signed in to GitTerm yet: run `gitterm login`."));
    if (!agents.length)
      console.log(
        `\nNo supported agent found. Install ${AGENTS.map((agent) => agent.label).join(", ")}, then run gitterm setup again.`,
      );
    console.log("\nMove a session to the cloud:");
    for (const agent of AGENTS)
      if (agents.some((entry) => entry.key === agent.key && entry.setUp))
        console.log(`  ${chalk.bold(agent.label)}: ${agent.howToMove}`);
    console.log(
      `  ${chalk.bold("Other agents")}: ask it to move this session to the cloud (gitterm-cloud skill).`,
    );
    console.log(
      "\nRun builds and tests on another machine: your agents use `gitterm run -- <command>`, and so can you. `gitterm sandbox setup` changes where they run, and `gitterm project disable sandbox` or `cloud` turns either off for a project.",
    );
  } catch (err) {
    handleError(err, args.json);
  }
}

/** The session to move: the one this process runs in, or the one named. */
function sessionToMove(args: { agent?: string; session?: string }) {
  const current = currentSession();
  if (args.session) {
    const agent = agentByKey(args.agent ?? current?.agent.key ?? "");
    return { agent, ref: args.session, fromSession: current?.ref === args.session };
  }
  // T3 Code also runs Pi and OpenCode, whose own session ids are then set too.
  if (process.env.T3CODE_THREAD_ID)
    throw new Error(
      "T3 Code moves threads itself. Run `gitterm t3 link` for a cloud workspace, then choose Continue on another machine.",
    );
  if (!current)
    throw new Error(
      "Run this from a supported agent's session, or pass --agent and --session. Supported: " +
        AGENTS.map((agent) => agent.key).join(", "),
    );
  return { ...current, fromSession: true };
}

export async function runMove(
  args: JsonArgs & {
    message?: string;
    agent?: string;
    session?: string;
    changes: boolean;
    provider?: string;
    connection?: string[];
    defaultConnections?: boolean;
  },
) {
  const reporter = progressReporter(args.json);
  try {
    assertProjectAllows(process.cwd(), "cloud");
    const { agent, ref, fromSession } = sessionToMove(args);
    const result = await moveToCloud(
      {
        cloud: gittermCloud(createGittermClient(), {
          provider: args.provider,
          connections: args.connection,
          defaultConnections: args.defaultConnections,
        }),
        local: localMachine(),
        agent,
        progress: reporter.progress,
      },
      { ref, message: args.message, changes: args.changes, fromSession },
    );
    reporter.stop();
    if (args.json) return printJson(result);
    success("Moved to a GitTerm cloud workspace. The conversation continues there.");
    for (const [label, link] of Object.entries(result.links)) console.log(`${label}: ${link}`);
    console.log(`Workspace: ${result.workspaceId}`);
    for (const warning of result.warnings) console.log(chalk.yellow(`Warning: ${warning}`));
    if (agent.key === "opencode")
      console.log(
        "Type /move in the original OpenCode session to show the QR code. Scan it with the OpenCode app.",
      );
    console.log(
      chalk.dim(
        `Bring it back later with: ${fromSession && agent.insideReturn ? "/return" : "gitterm return"}`,
      ),
    );
  } catch (err) {
    reporter.stop();
    handleError(err, args.json);
  }
}

async function pickRecord(
  records: MoveRecord[],
  pick: { workspaceId?: string; session?: string; json?: boolean },
): Promise<MoveRecord> {
  const open = records.filter((record) => !record.returnedAt);
  const session = pick.session ?? currentSession()?.ref;
  const match = pick.workspaceId
    ? open.find((record) => record.workspaceId === pick.workspaceId)
    : (open.find((record) => session && record.localRef === session) ??
      (!pick.session && open.length === 1 ? open[0] : undefined));
  if (match) return match;
  if (!open.length) throw new Error("No session from this machine is in the cloud.");
  if (!pick.workspaceId && !pick.session && !pick.json && process.stdin.isTTY)
    return open[
      await choose(
        "Which session should come back?",
        open.map(
          (record) =>
            `${record.agent} ${record.localRef}  ${chalk.dim(`${path.basename(record.root)} · moved ${record.movedAt} · ${record.workspaceId}`)}`,
        ),
      )
    ]!;
  throw new Error(
    `Several sessions are in the cloud; name one: ${open.map((record) => record.workspaceId).join(", ")}`,
  );
}

export async function runReturn(
  args: JsonArgs & {
    workspaceId?: string;
    session?: string;
    force: boolean;
    end: "pause" | "delete" | "keep";
    message?: string;
    detached?: boolean;
  },
) {
  let reporter: ReturnType<typeof progressReporter> | undefined;
  try {
    const record = await pickRecord(await loadRecords(), args);
    reporter = progressReporter(args.json || args.detached);
    const agent = agentByKey(record.agent);
    const local = localMachine();
    // Asked of the record's own agent: one agent started from another has both their session ids.
    const inside = record.localRef === agent.currentSession(process.env);
    if (inside && agent.insideReturn) throw new Error(agent.insideReturn);

    // Run from the session it returns to, it waits for the session's reply to end: a session
    // can only be replaced while nothing writes to it.
    if (!args.detached && inside) {
      const dir = path.join(process.env.HOME || homedir(), ".config", "gitterm");
      mkdirSync(dir, { recursive: true });
      const log = path.join(dir, `return-${record.workspaceId}.log`);
      const out = openSync(log, "a");
      const child = spawn(
        process.execPath,
        [
          process.argv[1]!,
          "return",
          record.workspaceId,
          "--detached",
          "--end",
          args.end,
          ...(args.force ? ["--force"] : []),
          ...(args.message ? ["--message", args.message] : []),
        ],
        { detached: true, stdio: ["ignore", out, out] },
      );
      child.unref();
      reporter.stop();
      const result = { scheduled: true, workspaceId: record.workspaceId, log };
      if (args.json) return printJson(result);
      success(
        "The cloud session comes back once this reply ends; this session then wakes up with a summary.",
      );
      console.log(chalk.dim(`Log: ${log}`));
      return;
    }

    if (args.detached) {
      for (let waited = 0; ; waited += 2) {
        const status = await agent.session(local).status({ ref: record.localRef });
        if (!status.busy) break;
        if (waited > 30 * 60) throw new Error("The session was still working after 30 minutes.");
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }

    const result = await returnFromCloud(
      { cloud: gittermCloud(createGittermClient()), local, agent, progress: reporter.progress },
      record,
      { force: args.force, end: args.end, message: args.message },
    ).catch(async (error: unknown) => {
      if (args.detached)
        await agent
          .session(local)
          .notify({
            ref: record.localRef,
            where: "local",
            message: `[GitTerm] Bringing this session back from the cloud failed: ${error instanceof Error ? error.message : String(error)}\nNothing here changed; the cloud workspace ${record.workspaceId} is as it was. Tell the user, then wait.`,
          })
          .catch(() => {});
      throw error;
    });
    reporter.stop();
    if (args.json) return printJson(result);
    success("Back from the cloud: the checkout and conversation are here again.");
    if (result.link) console.log(`Session: ${result.link}`);
    for (const warning of result.warnings) console.log(chalk.yellow(`Warning: ${warning}`));
  } catch (err) {
    reporter?.stop();
    handleError(err, args.json);
  }
}

export async function runMoves(args: JsonArgs) {
  try {
    const records = (await loadRecords()).filter((record) => !record.returnedAt);
    if (args.json) return printJson(records);
    if (!records.length) return console.log("No sessions from this machine are in the cloud.");
    for (const record of records)
      console.log(
        `${record.workspaceId}  ${record.agent} ${record.localRef} → ${record.cloudRef}  (moved ${record.movedAt})`,
      );
  } catch (err) {
    handleError(err, args.json);
  }
}

/**
 * What `gitterm t3 link` links, checked before anything is created: T3 Code only moves a thread
 * from a Git repository with a commit. `repo` false (`--no-repo`) is a workspace with no
 * checkout; an explicit `--repo` is taken as given, since the thread may live in another folder
 * than this one.
 */
export async function t3LinkSource(cwd: string, repo?: string | false) {
  if (repo === false) return { repo: undefined, project: undefined };
  if (repo)
    return {
      repo,
      project: repo
        .replace(/\/+$/, "")
        .split(/[/:]/)
        .pop()
        ?.replace(/\.git$/, ""),
    };
  const root = await checkoutRoot(cwd).catch(() => undefined);
  if (!root)
    throw new Error(
      `${cwd} is not a Git repository, so T3 Code can't move a thread from it. Nothing was created.\n  Run this in the folder of the thread you want to move, pass --repo <url>, or add --no-repo for a workspace with no checkout.`,
    );
  const committed = await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]).then(
    () => true,
    () => false,
  );
  if (!committed)
    throw new Error(
      `${root} has no commits yet, so T3 Code can't move a thread from it. Nothing was created.\n  Commit once, then run this again: git commit --allow-empty -m "Initial commit"`,
    );
  // The main checkout's folder: T3 runs threads in worktrees named after the thread.
  const common = (await git(root, ["rev-parse", "--git-common-dir"])).toString().trim();
  return {
    repo: await repositoryUrl(root),
    project: path.basename(path.dirname(path.resolve(root, common))),
  };
}

/** T3 Code's longest environment name. */
const T3_NAME_LIMIT = 64;
const T3_METADATA = { "t3.environment": "linked" };

/**
 * One name for the workspace, in the dashboard and in T3 Code's machine picker, numbered
 * past the names already `taken`: "shop · GitTerm", then "shop · GitTerm · 2".
 */
export function t3EnvironmentName(project?: string, taken: string[] = []) {
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? " · GitTerm" : ` · GitTerm · ${n}`;
    const name = `${(project || "T3 Code").slice(0, T3_NAME_LIMIT - suffix.length)}${suffix}`;
    if (!taken.includes(name)) return name;
  }
}

/** Your running and paused T3 Code workspaces. */
async function t3Workspaces(client: ReturnType<typeof createGittermClient>) {
  const listed = await client.workspaces.list({
    status: "active",
    metadata: T3_METADATA,
    limit: 100,
  });
  return listed.workspaces;
}

/**
 * Rejects `gitterm t3 link` flags that would link the wrong thing. yargs takes `--repo` with
 * no value as "" and a repeated flag as an array.
 */
function checkT3LinkFlags(args: { repo?: unknown; name?: unknown }) {
  if (Array.isArray(args.repo)) throw new Error("Pass --repo <url> or --no-repo, once.");
  if (args.repo === "") throw new Error("--repo needs a repository URL.");
  if (Array.isArray(args.name)) throw new Error("Pass --name once.");
  const name = typeof args.name === "string" ? args.name.trim() : undefined;
  if (name === "") throw new Error("--name needs a name.");
  if (name && name.length > T3_NAME_LIMIT)
    throw new Error(`--name can be at most ${T3_NAME_LIMIT} characters for T3 Code.`);
}

/** A T3 Code workspace linked to this machine's T3 Code, for T3's own thread moves and `delegate_task`. */
export async function runT3Link(
  args: JsonArgs & {
    repo?: string | false;
    ref?: string;
    name?: string;
    access: string;
    provider?: string;
    connection?: string[];
    defaultConnections?: boolean;
  },
) {
  const reporter = progressReporter(args.json);
  const client = createGittermClient();
  const cloud = gittermCloud(client, {
    provider: args.provider,
    connections: args.connection,
    defaultConnections: args.defaultConnections,
  });
  let workspaceId: string | undefined;
  try {
    checkT3LinkFlags(args);
    t3Binary();
    const { repo, project } = await t3LinkSource(process.cwd(), args.repo);
    const name =
      args.name?.trim() ||
      t3EnvironmentName(
        project,
        (await t3Workspaces(client)).map((workspace) => workspace.name ?? ""),
      );
    reporter.progress("Creating the cloud workspace");
    workspaceId = await cloud.create({
      agent: "t3code",
      name,
      repo,
      branch: args.ref,
      metadata: T3_METADATA,
      idempotencyKey: `t3-environment:${crypto.randomUUID()}`,
    });
    reporter.progress("Waiting for the workspace to start");
    const { url, directory } = await cloud.ready(workspaceId);
    reporter.progress("Linking it to your T3 Code");
    const linked = await pairEnvironment(cloud.machine(workspaceId), {
      workspaceId,
      url,
      cwd: directory,
      access: args.access,
      name,
    });
    reporter.stop();
    const result = { workspaceId, ...linked, url };
    if (args.json) return printJson(result);
    const machine = chalk.bold(result.environmentName);
    success("Cloud workspace ready");
    console.log(
      [
        "",
        `  Machine   ${machine}`,
        "",
        "  In T3 Code, right-click your thread and choose",
        `  ${chalk.bold(`Continue on another machine → ${result.environmentName}`)}`,
        "",
        chalk.dim("  Move threads back here: gitterm t3 return"),
        chalk.dim(`  Delete workspace: gitterm t3 unlink ${workspaceId}`),
      ].join("\n"),
    );
  } catch (err) {
    reporter.stop();
    if (workspaceId) await cloud.end(workspaceId, "delete").catch(() => {});
    handleError(err, args.json);
  }
}

/** Asks which T3 Code workspace to act on. */
async function chooseT3Workspace(verb: string) {
  const workspaces = await t3Workspaces(createGittermClient());
  if (!workspaces.length) throw new Error("You have no T3 Code workspaces.");
  return workspaces[
    await choose(
      `Which machine do you want to ${verb}?`,
      // Told apart by repository and age too (startedAt is set at creation).
      workspaces.map((workspace) => {
        const details = [
          workspace.status,
          workspace.repositoryUrl?.replace(/^https:\/\//, "") ?? "no checkout",
          workspace.startedAt &&
            `created ${new Date(workspace.startedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`,
        ];
        return `${workspace.name ?? workspace.id}  ${chalk.dim(details.filter(Boolean).join(" · "))}`;
      }),
    )
  ]!;
}

/**
 * Lets the workspace reach this machine's T3 Code until the user says their threads are back:
 * T3's "Continue on another machine" there then lists this machine.
 */
async function bringBack(workspaceId: string, name: string) {
  const cloud = gittermCloud(createGittermClient());
  const spin = startSpinner("Opening a way back to this machine");
  try {
    await cloud.ready(workspaceId);
    const way = await openReturn(cloud.machine(workspaceId), { label: name });
    spin?.stop();
    console.log(
      [
        "",
        `  In T3 Code, right-click each thread on ${chalk.bold(name)} and choose`,
        `  ${chalk.bold(`Continue on another machine → ${way.name}`)}`,
        "",
      ].join("\n"),
    );
    // The workspace already reaches this machine another way: nothing to hold open.
    if (way.existing)
      return console.log(chalk.dim("  It uses the link the workspace already has."));
    let done = false;
    void way.closed.then(() => {
      if (!done) warn("Lost the connection to the workspace. Run gitterm t3 return again.");
    });
    // Ctrl+C exits here; the relay then closes its port by itself.
    while (!(await confirm("Done moving threads back?", true)));
    done = true;
    try {
      await way.close();
      success("Closed the way back.");
    } catch (error) {
      warn((error as Error).message);
    }
  } finally {
    spin?.stop();
  }
}

export async function runT3Return(args: { workspaceId?: string }) {
  try {
    if (!process.stdin.isTTY)
      throw new Error("gitterm t3 return waits in a terminal while you move threads back.");
    const picked = args.workspaceId
      ? { id: args.workspaceId, name: undefined }
      : await chooseT3Workspace("move threads back from");
    await bringBack(picked.id, picked.name ?? picked.id);
  } catch (err) {
    handleError(err);
  }
}

export async function runT3Unlink(args: JsonArgs & { workspaceId?: string; pause?: boolean }) {
  try {
    if (!args.workspaceId && (args.json || !process.stdin.isTTY))
      throw new Error("Name the workspace: gitterm t3 unlink <workspaceId>.");
    const picked = args.workspaceId
      ? undefined
      : await chooseT3Workspace(args.pause ? "pause" : "unlink");
    const workspaceId = args.workspaceId ?? picked!.id;
    const client = createGittermClient();
    const workspace = args.pause
      ? undefined
      : (picked ?? (await client.workspaces.get(workspaceId)));
    const terminated = workspace?.status === "terminated";
    const name = picked?.name ?? workspaceId;
    const movedBack =
      !terminated &&
      !args.pause &&
      !args.json &&
      (await confirm(`Move threads on ${name} back to this machine first?`, true));
    if (movedBack) await bringBack(workspaceId, name);
    if (
      !terminated &&
      !args.pause &&
      !args.json &&
      process.stdin.isTTY &&
      !(await confirm(`Delete ${name}? Work there that hasn't moved back is lost.`))
    )
      return console.log("Kept it.");
    if (workspace) {
      await unpairEnvironment(workspaceId, async () => {
        if (!terminated) {
          const runtime = await client.workspaces.getRuntimeAccess(workspaceId).catch((error) => {
            if (!workspace.domain) throw error;
          });
          if (runtime?.url) return runtime.url;
        }
        if (workspace.domain) return `https://${workspace.domain}`;
        throw new Error(`Cannot locate the T3 Code link for ${name}.`);
      });
    }
    if (!terminated) await gittermCloud(client).end(workspaceId, args.pause ? "pause" : "delete");
    if (args.json) return printJson({ workspaceId, ended: args.pause ? "paused" : "deleted" });
    if (args.pause) return success("Paused the workspace.");
    success(terminated ? "Removed the T3 Code link." : "Unlinked and deleted the workspace.");
    // The T3 Code app keeps its own connection to the workspace, which only the app can remove.
    console.log(
      chalk.dim(`  If T3 Code still lists ${name} under Settings → Environments, remove it there.`),
    );
  } catch (err) {
    handleError(err, args.json);
  }
}
