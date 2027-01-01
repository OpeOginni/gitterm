import { createHash } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { ACCOUNT_DEFAULT } from "@gitterm/sdk";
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
import { shellCommand, withSetup } from "../run-setup.js";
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
      const existing = (await client.list()).find(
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

/** Prints the job's output as it grows, until it ends. */
async function follow(client: SandboxClient, sandboxId: string, jobId: string): Promise<JobView> {
  const ref = refOf(client, sandboxId);
  let offset = 0;
  let pause = 250;
  for (;;) {
    const view = await client.job(ref, jobId, { offset, limit: 512 * 1024 });
    process.stdout.write(view.log.text);
    const grew = view.log.nextOffset > offset;
    offset = view.log.nextOffset;
    const done = view.state.status !== "running" && offset >= view.log.totalBytes;
    if (done) return view;
    pause = grew ? 250 : Math.min(pause * 1.5, 2_000);
    await sleep(pause);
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

/** `gitterm run -- npm test`: the command, on another machine, as if it ran here. */
export async function runCommand(
  args: Common &
    Approval & {
      command: string[];
      machine?: string;
      timeout?: number;
      session?: string;
      install?: boolean;
    },
) {
  try {
    if (!args.command.length)
      throw new Error("Give the command to run, such as `gitterm run -- npm test`.");
    const cwd = await realpath(args.dir ?? process.cwd());
    allowed(cwd);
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
      { ...args, dir: cwd },
      `Send this project's files to a sandbox${machine ? ` on ${describeScope(scope)}` : ""} and run commands there, charged to ${describeSandboxAccount(account).chargedTo}?`,
      scope,
      account,
    );

    const started = Date.now();
    const spin = startSpinner("Preparing the sandbox...");
    const [captured, env] = await Promise.all([
      captureSource(project, {
        exclude: settings.exclude,
        maxBytes: sourceLimitBytes(settings.maxSourceMiB),
      }),
      envFileVars(settings, project),
    ]).finally(() => spin?.stop());
    const directory = path.relative(project, cwd).split(path.sep).join("/");
    const text = shellCommand(args.command);
    const command =
      args.install === false ? text : withSetup(text, captured.snapshot.files, directory);
    const start = async () => {
      const { id } = await sandboxForRuns(client, project, machine, args.session);
      const ref = refOf(client, id);
      await client.sync(ref, captured);
      const { job } = await client.exec(ref, {
        command,
        cwd: directory || undefined,
        env,
        timeoutMinutes: args.timeout ?? client.limits.maxJobMinutes,
        sessionId: args.session,
      });
      return { id, jobId: job.id };
    };
    // The one it found may be gone by the time it is used, for example past its lifetime.
    const { id, jobId } = await start().catch((error: unknown) => {
      if (isSandboxProviderError(error) && error.code === "not_found") return start();
      throw error;
    });

    const stop = () => {
      void client
        .cancel(refOf(client, id), jobId)
        .catch(() => {})
        .finally(() => process.exit(130));
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    const code = exitCodeOf(await follow(client, id, jobId));
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    say(
      `ran in sandbox ${id} in ${Math.round((Date.now() - started) / 1000)}s. Files it wrote stay there.`,
    );
    process.exitCode = code;
  } catch (error) {
    handleError(error, args.json);
  }
}
