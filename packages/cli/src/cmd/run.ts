import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { ACCOUNT_DEFAULT, isAutoCheck, recordRun } from "@gitterm/sdk";
import {
  captureSource,
  defaultStoreDirectory,
  describeSandboxAccount,
  findSandboxMachine,
  isSandboxProviderError,
  listSandboxMachines,
  machineApproval,
  sourceLimitBytes,
  withFileLock,
  type JobView,
  type SandboxClient,
  type SandboxRecord,
} from "@gitterm/sdk/sandbox";
import chalk from "chalk";
import { SENT_BECAUSE, shellCommand, withSetup } from "../run-setup.js";
import { handleError, startSpinner } from "../ui.js";
import { describeScope, projectRoot } from "./project.js";
import {
  allowed,
  approve,
  clientFor,
  envFileVars,
  refOf,
  type Approval,
  type Common,
} from "./sandbox.js";

/** Marks the sandbox a checkout's runs share, and names it in `gitterm sandbox list`. */
const RUN_PURPOSE = "builds and tests";
const DAY_MINUTES = 24 * 60;
/** Starting a machine can take minutes on some providers; a run waiting for one waits this long. */
const START_LOCK_MS = 5 * 60_000;

/** Progress goes to stderr, so the command's own output can be piped. */
const say = (text: string) => console.error(chalk.dim(`gitterm: ${text}`));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The sandbox this checkout's runs share, started when there is none. */
async function sandboxForRuns(
  client: SandboxClient,
  project: string,
  machine: string | undefined,
  sessionId: string | undefined,
): Promise<SandboxRecord> {
  const kept = `${client.identity.account}\0${machine ?? ""}\0${project}`;
  const lock = path.join(
    defaultStoreDirectory(),
    `run-${createHash("sha256").update(kept).digest("hex").slice(0, 16)}`,
  );
  await mkdir(defaultStoreDirectory(), { recursive: true, mode: 0o700 });
  // Agents start several commands at once; without the lock each would start a machine.
  return withFileLock(
    lock,
    async () => {
      const records = client.store
        ? (await client.store.list()).filter(
            (record) =>
              record.mode === client.identity.mode &&
              record.provider === client.identity.provider &&
              record.account === client.identity.account,
          )
        : await client.list();
      const existing = records.find(
        (record) =>
          record.project === project &&
          record.purpose === RUN_PURPOSE &&
          (record.machine ?? ACCOUNT_DEFAULT) === (machine ?? ACCOUNT_DEFAULT) &&
          record.state !== "terminated",
      );
      if (existing) return existing;
      say("starting a sandbox");
      // Where an idle sandbox pauses, keeping it costs nothing, and the next run finds its
      // dependencies installed. Elsewhere it is billed until its lifetime ends.
      const pausesWhenIdle =
        client.identity.mode === "managed" && client.capabilities.pause === "stateful";
      return client.create({
        ...(machine ? { machine } : {}),
        purpose: RUN_PURPOSE,
        project,
        sessionId: sessionId ?? null,
        lifetimeMinutes: pausesWhenIdle
          ? client.limits.maxLifetimeMinutes
          : client.limits.defaultLifetimeMinutes,
      });
    },
    START_LOCK_MS,
  );
}

const LOG_CHUNK_BYTES = 1024 * 1024;
const FOLLOW_WAIT_MS = 10_000;

/** Prints the job's output as it grows, until it ends. */
async function follow(
  client: SandboxClient,
  sandboxId: string,
  jobId: string,
  initial?: JobView,
): Promise<JobView> {
  const ref = refOf(client, sandboxId);
  let offset = 0;
  let view = initial;
  for (;;) {
    const started = Date.now();
    const waitMs = view ? 0 : FOLLOW_WAIT_MS;
    view ??= await client.job(ref, jobId, {
      offset,
      limit: LOG_CHUNK_BYTES,
      waitMs,
    });
    process.stdout.write(view.log.text);
    const grew = view.log.nextOffset > offset;
    offset = view.log.nextOffset;
    const done = view.state.status !== "running" && offset >= view.log.totalBytes;
    if (done) return view;
    if (offset < view.log.totalBytes) {
      view = await client.job(ref, jobId, { offset, limit: LOG_CHUNK_BYTES, waitMs: 0 });
      continue;
    }
    // Guard against tight loops when a mocked client returns without waiting.
    if (!grew && waitMs > 0 && Date.now() - started < 200) await sleep(250);
    view = undefined;
  }
}

/** The exit code a shell would give, with a word on why when it isn't the command's own. */
function exitCodeOf({ job, state }: JobView): number {
  if (state.oomKilled)
    say("ran out of memory. Use fewer workers, or a larger machine: gitterm run --machine large …");
  if (state.status === "succeeded") return 0;
  if (state.status === "timed_out") {
    say(`stopped after ${Math.round(job.timeoutMs / 60_000)} minutes. Use --timeout for longer.`);
    return 124;
  }
  if (state.status === "lost") say("the sandbox stopped before the command finished.");
  return state.exitCode || 1;
}

type RunArgs = Common &
  Approval & {
    command: string[];
    machine?: string;
    timeout?: number;
    session?: string;
    install?: boolean;
    /** Sent without the agent choosing to: never ask, and run it here when it can't be sent. */
    orLocal?: keyof typeof SENT_BECAUSE;
  };

/** Sends the checkout and starts the command, and says where it runs. */
async function startRun(args: RunArgs) {
  const cwd = await realpath(args.dir ?? process.cwd());
  allowed(cwd);
  const text = shellCommand(args.command);
  const project = await realpath(await projectRoot(cwd));
  const { client, settings, account } = await clientFor(args, {
    maxLifetimeMinutes: DAY_MINUTES,
  });
  const offers = args.machine ? await listSandboxMachines(account) : [];
  const offer = args.machine ? findSandboxMachine(offers, args.machine) : undefined;
  if (args.machine && !offer)
    throw new Error(
      `This account has no machine "${args.machine}". It has: ${offers.map((item) => item.key).join(", ")}.`,
    );
  const machine = offer && !offer.isDefault ? offer.key : undefined;
  const scope = `${account.name}/${machine ? machineApproval(offers, machine) : ACCOUNT_DEFAULT}`;
  await approve(
    {
      ...args,
      dir: cwd,
      json: args.json || Boolean(args.orLocal),
      // An agent can add --or-local itself, so what it runs has to qualify too.
      auto: Boolean(args.orLocal) && isAutoCheck(text, cwd),
    },
    `Send this project's files to a sandbox${machine ? ` on ${describeScope(scope)}` : ""} and run commands there, charged to ${describeSandboxAccount(account).chargedTo}?`,
    scope,
    account,
  );

  const spin = startSpinner("Preparing the sandbox...");
  const [captured, env] = await Promise.all([
    captureSource(project, {
      exclude: settings.exclude,
      maxBytes: sourceLimitBytes(settings.maxSourceMiB),
    }),
    envFileVars(settings, project),
  ]).finally(() => spin?.stop());
  const directory = path.relative(project, cwd).split(path.sep).join("/");
  const command =
    args.install === false ? text : withSetup(text, captured.snapshot.files, directory);
  const start = async (onJob: (id: string, jobId: string) => void) => {
    const { id } = await sandboxForRuns(client, project, machine, args.session);
    const ref = refOf(client, id);
    const view = await client.exec(ref, {
      source: captured,
      command,
      cwd: directory || undefined,
      env,
      timeoutMinutes: args.timeout ?? client.limits.maxJobMinutes,
      sessionId: args.session,
      offset: 0,
      limit: LOG_CHUNK_BYTES,
      waitMs: FOLLOW_WAIT_MS,
      onStart: (jobId) => onJob(id, jobId),
    });
    return { client, id, jobId: view.job.id, view };
  };
  return { client, start };
}

/** Runs the command on this computer, as the agent's shell would have. */
async function runHere(args: RunArgs, error: unknown) {
  const reason =
    (error as { code?: string }).code === "NEEDS_APPROVAL"
      ? "sending it needs the user's approval, or this month's limit is used up"
      : error instanceof Error
        ? error.message
        : String(error);
  say(`running it on this computer: ${reason}`);
  const child = spawn(process.env.SHELL || "/bin/sh", ["-c", shellCommand(args.command)], {
    stdio: "inherit",
    cwd: args.dir,
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
  const [code] = (await once(child, "exit")) as [number | null];
  process.exitCode = code ?? 1;
}

/** `gitterm run -- npm test`: the command, on another machine, as if it ran here. */
export async function runCommand(args: RunArgs) {
  try {
    if (!args.command.length)
      throw new Error("Give the command to run, such as `gitterm run -- npm test`.");
    const began = Date.now();
    const prepared = await startRun(args).catch((error: unknown) => {
      if (!args.orLocal) throw error;
      return runHere(args, error);
    });
    if (!prepared) return;
    const { client, start } = prepared;
    let active: { id: string; jobId: string } | undefined;
    const stop = () => {
      if (!active) process.exit(130);
      void client
        .cancel(refOf(client, active.id), active.jobId)
        .catch(() => {})
        .finally(() => process.exit(130));
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      const onJob = (id: string, jobId: string) => {
        active = { id, jobId };
      };
      // The one it found may be gone by the time it is used, for example past its lifetime.
      const run = await start(onJob)
        .catch((error: unknown) => {
          if (isSandboxProviderError(error) && error.code === "not_found") return start(onJob);
          throw error;
        })
        .catch((error: unknown) => {
          if (!args.orLocal) throw error;
          return runHere(args, error);
        });
      if (!run) return;
      if (args.orLocal) say(`on another machine, because ${SENT_BECAUSE[args.orLocal]}.`);
      const { id, jobId, view } = run;
      active = { id, jobId };
      const code = exitCodeOf(await follow(client, id, jobId, view));
      const ms = Date.now() - began;
      recordRun(shellCommand(args.command), args.dir ?? process.cwd(), ms, code === 0, "sandbox");
      say(
        `ran in sandbox ${id} in ${Math.round(ms / 1000)}s. Files it wrote stay there.${args.orLocal ? " GITTERM_LOCAL=1 before a command keeps it here." : ""}`,
      );
      if (code && args.orLocal)
        say(
          "the sandbox has no .env files or local services. If that is why it failed, run it again with GITTERM_LOCAL=1 before it.",
        );
      process.exitCode = code;
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
    }
  } catch (error) {
    handleError(error, args.json);
  }
}
