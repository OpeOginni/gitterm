import { chmod, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseEnv } from "node:util";
import {
  ACCOUNT_DEFAULT,
  approveEverywhere,
  approveProject,
  assertProjectAllows,
  computerSettings,
  createGittermClient,
  DEFAULT_GITTERM_SERVER_URL,
  loadConfig,
  projectApproves,
  projectSettings,
  setMonthlyLimit,
} from "@gitterm/sdk";
import {
  captureSource,
  CLI_LOGIN_PROVIDERS,
  cliLogin,
  createSandboxBackend,
  createSandboxClient,
  describeSandboxAccount,
  findSandboxMachine,
  listSandboxMachines,
  machineApproval,
  isOwnKey,
  loadSandboxSettingsFile,
  sandboxSettingsPath,
  projectDir,
  resolveSandboxAccount,
  sourceLimitBytes,
  startPreviewProxy,
  type JobView,
  type SandboxAccount,
  type SandboxAccountConfig,
  type SandboxClient,
  type SandboxLimits,
  type SandboxRecord,
  type SandboxSettings,
} from "@gitterm/sdk/sandbox";
import chalk from "chalk";
import {
  ask,
  choose,
  confirm,
  handleError,
  printJson,
  startSpinner,
  success,
  warn,
} from "../ui.js";
import { signIn } from "./auth.js";
import { describeScope, projectRoot } from "./project.js";

export type Common = { json?: boolean; account?: string };

/** Dollars a month an "Always" covers on a Gitterm account, until the user sets another limit. */
export const DEFAULT_MONTHLY_LIMIT = 5;

/** With no settings file, sandboxes go through the signed-in GitTerm account. */
export const loadSettings = async (): Promise<SandboxSettings> => loadSandboxSettingsFile() ?? {};

/** Refuses when sandboxes are turned off for the project at `dir` on this machine. */
export const allowed = (dir?: string) => assertProjectAllows(dir ?? process.cwd(), "sandbox");

/** The checkout a command works on, as the path its records and setup snapshots use. */
const checkout = (dir?: string) => realpath(dir ?? process.cwd());

/** Variables from the settings' env files, read from the checkout. Later files win. */
export async function envFileVars(settings: SandboxSettings, dir?: string) {
  const vars: Record<string, string> = Object.create(null);
  if (!settings.envFiles?.length) return vars;
  const root = await checkout(dir);
  for (const file of settings.envFiles) {
    const content = await readFile(path.resolve(root, file), "utf8").catch(() => {
      throw new Error(`Cannot read ${file} from the envFiles setting`);
    });
    Object.assign(vars, parseEnv(content));
  }
  return vars;
}

/**
 * Setup snapshots are on when the settings turn them on, the provider can save them, and the
 * account does not start every sandbox from its own snapshot.
 */
function snapshotsOn(settings: SandboxSettings, client: SandboxClient, account: SandboxAccount) {
  return (
    settings.snapshots === true &&
    client.snapshotEffect !== null &&
    !describeSandboxAccount(account).pinnedSnapshot
  );
}

export async function clientFor(
  args: Common,
  limits?: Partial<SandboxLimits>,
): Promise<{ client: SandboxClient; settings: SandboxSettings; account: SandboxAccount }> {
  const settings = await loadSettings();
  const account = await resolveSandboxAccount(settings, args.account);
  return {
    settings,
    account,
    client: createSandboxClient({
      backend: createSandboxBackend(account),
      limits: { ...limits, ...settings.limits },
    }),
  };
}

export const refOf = (client: SandboxClient, id: string) => ({ ...client.identity, id });

async function guarded<T>(
  args: Common,
  text: string,
  action: () => Promise<T>,
  print: (value: T) => void,
) {
  const spin = startSpinner(text, args.json);
  try {
    const value = await action();
    spin?.stop();
    if (args.json) printJson(value);
    else print(value);
  } catch (error) {
    spin?.stop();
    handleError(error, args.json);
  }
}

export type Approval = { yes?: boolean; always?: boolean; everywhere?: boolean; dir?: string };

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/**
 * Why an "Always" doesn't cover starting compute right now: this month's sandboxes have used up
 * the limit it came with. Null when it does.
 */
async function overLimit(
  account: SandboxAccount,
  monthlyLimit: number | null | undefined,
): Promise<string | null> {
  // The provider bills an account of the user's own, and GitTerm doesn't see what it costs.
  if (account.ownKey || monthlyLimit == null) return null;
  const { usedCents } = await account.client.sandboxes.spend().catch(() => {
    throw new Error(
      `This Gitterm server can't say what sandboxes cost, so the $${monthlyLimit} a month limit can't be checked. Update the server, or run \`gitterm sandbox limit off\`.`,
    );
  });
  if (usedCents === null || usedCents < monthlyLimit * 100) return null;
  return `Sandboxes have used ${dollars(usedCents)} of the $${monthlyLimit} you allowed this month. Run this anyway?`;
}

/** Saves "Always" for `scope` in every project, within the limit that comes with it. */
export function allowEverywhere(scope: string) {
  approveEverywhere(scope);
  if (computerSettings().monthlyLimit === undefined) setMonthlyLimit(DEFAULT_MONTHLY_LIMIT);
}

/**
 * Asks before a step that costs money or shares the checkout. Routine steps (create, sync,
 * apply) pass the `scope` an "Always" is saved for (see `projectApproves`), in this project or on
 * this computer, and don't ask once it is; secrets and public previews have none and ask every
 * time. One that starts compute also passes the `account`, whose monthly limit the "Always" stays
 * within. `--yes` approves once; `--always` and `--everywhere` also save the scope. Without a
 * terminal, a step that needs asking fails with NEEDS_APPROVAL, carrying the question, so an
 * agent or plugin asks the user. A command asks at most one question, so `--yes` answers only
 * what was asked. `auto` is for what `gitterm sandbox auto` sent, which its own approval covers,
 * always within a limit.
 */
export async function approve(
  args: Common & Approval & { auto?: boolean },
  question: string,
  scope?: string,
  account?: SandboxAccount,
) {
  const root = await projectRoot(args.dir);
  const save = (everywhere: boolean) => {
    if (everywhere) return allowEverywhere(scope!);
    approveProject(root, scope!);
    if (computerSettings().monthlyLimit === undefined) setMonthlyLimit(DEFAULT_MONTHLY_LIMIT);
  };
  if (scope && (args.always || args.everywhere)) save(args.everywhere === true);
  else if (args.yes) return;
  if (
    scope &&
    (projectApproves(projectSettings(root), scope) ||
      projectApproves(computerSettings(), scope) ||
      (args.auto && computerSettings().autoApproved === scope))
  ) {
    const { monthlyLimit = args.auto ? DEFAULT_MONTHLY_LIMIT : undefined } = computerSettings();
    const over = account && (await overLimit(account, monthlyLimit));
    if (!over) return;
    question = over;
    scope = undefined;
  }
  const { monthlyLimit = DEFAULT_MONTHLY_LIMIT } = computerSettings();
  const upTo = account && !account.ownKey && monthlyLimit ? `, up to $${monthlyLimit} a month` : "";
  const always = scope
    ? `Always on ${describeScope(scope)} in this project${upTo}`
    : (false as const);
  const everywhere = scope
    ? `Always on ${describeScope(scope)} in every project on this computer${upTo}`
    : (false as const);
  if (args.json || !process.stdin.isTTY)
    throw Object.assign(
      new Error(
        `Needs the user's approval: ${question} Ask them, then run again with --yes (this once)${scope ? `, --always (always in this project${upTo}) or --everywhere (always in every project on this computer${upTo})` : ""}.`,
      ),
      { code: "NEEDS_APPROVAL", details: { question, always, everywhere } },
    );
  if (!always) {
    if (!(await confirm(question))) throw new Error("Not approved.");
    return;
  }
  const answer = await choose(question, ["Yes", always, everywhere as string, "No"]);
  if (answer === 3) throw new Error("Not approved.");
  if (answer > 0) save(answer === 2);
}

/**
 * Asks once, at setup, what agents would otherwise stop to ask in every project. Skipped when it
 * was answered before, or when there is no account to run on yet.
 */
export async function askToRunWithoutAsking() {
  const account = await loadSettings()
    .then(resolveSandboxAccount)
    .catch(() => null);
  if (!account) return;
  const scope = `${account.name}/${ACCOUNT_DEFAULT}`;
  if (projectApproves(computerSettings(), scope)) return;
  const { monthlyLimit = DEFAULT_MONTHLY_LIMIT } = computerSettings();
  const cost = account.ownKey
    ? `, charged to ${describeSandboxAccount(account).chargedTo}`
    : monthlyLimit
      ? `, up to $${monthlyLimit} a month`
      : "";
  const answer = await choose(
    `Let your agents run builds and tests in sandboxes without asking? That sends them the project's files${cost}.`,
    ["Yes, in every project on this computer", "Ask me in each project"],
  );
  if (answer === 0) allowEverywhere(scope);
}

/** A job that ended without succeeding fails the CLI too, so scripts and CI see it. */
function exitWithJob(view: JobView): JobView {
  const { status, exitCode } = view.state;
  if (status !== "succeeded" && status !== "running") process.exitCode = exitCode || 1;
  return view;
}

function printJob(view: JobView) {
  const { job, state, log } = view;
  const oom = Boolean(state.oomKilled);
  console.log(
    `${chalk.bold(job.id)} ${state.status}${state.exitCode === null ? "" : ` (exit ${state.exitCode})`}${oom ? chalk.yellow(" [out of memory]") : ""}`,
  );
  if (oom) {
    warn(
      "Killed (likely out of memory). Run fewer tasks in parallel (e.g. -j1, fewer test or build workers) or bound the Node heap (e.g. NODE_OPTIONS=--max-old-space-size=2560). Need more memory? Use a larger machine size.",
    );
  }
  console.log(
    chalk.dim(
      `snapshot ${job.snapshotId ?? "none"}  started ${state.startedAt ?? "-"}  finished ${state.finishedAt ?? "-"}  alive ${state.processAlive}`,
    ),
  );
  console.log(chalk.dim(`output bytes ${log.offset}-${log.nextOffset} of ${log.totalBytes}`));
  process.stdout.write(log.text.endsWith("\n") || !log.text ? log.text : `${log.text}\n`);
}

export async function runSandboxAccount(args: Common) {
  await guarded(
    args,
    "Reading settings...",
    async () => {
      const account = await resolveSandboxAccount(await loadSettings(), args.account);
      return {
        ...describeSandboxAccount(account),
        machines: await listSandboxMachines(account),
        configFile: sandboxSettingsPath(),
      };
    },
    (summary) => {
      console.log(`${chalk.bold(summary.name)}  ${summary.provider}`);
      console.log(
        `credential: ${summary.credentialSource}${summary.credentialPresent ? "" : chalk.red(" (missing)")}`,
      );
      console.log(`charged to: ${summary.chargedTo}`);
      console.log(`machine: ${summary.machine}`);
      for (const m of summary.machines) console.log(`${m.key}  ${m.name}  ${m.description ?? ""}`);
    },
  );
}

/** Every machine the account can start, under the names all providers share. */
export async function runSandboxMachines(args: Common) {
  await guarded(
    args,
    "Reading machines...",
    async () =>
      listSandboxMachines(await resolveSandboxAccount(await loadSettings(), args.account)),
    (machines) => {
      if (!machines.length) return console.log("This account offers no choice of machine.");
      for (const machine of machines)
        console.log(
          [
            chalk.bold(machine.key),
            machine.vcpus && `${machine.vcpus} vCPU`,
            machine.memoryGb && `${machine.memoryGb} GB`,
            machine.priceMicrosPerHour != null && `$${machine.priceMicrosPerHour / 1e6}/hour`,
            machine.isDefault && "default",
            machine.description && chalk.dim(machine.description),
          ]
            .filter(Boolean)
            .join("  "),
        );
    },
  );
}

/** Shows or sets what sandboxes may cost a month before GitTerm asks again. */
export async function runSandboxLimit(args: Common & { amount?: string }) {
  await guarded(
    args,
    "Reading the limit...",
    async () => {
      if (args.amount !== undefined) {
        const amount = args.amount === "off" ? null : Number(args.amount.replace(/^\$/, ""));
        if (amount !== null && !(amount > 0))
          throw new Error("Give the limit in dollars a month, such as 10, or off.");
        setMonthlyLimit(amount);
      }
      const account = await resolveSandboxAccount(await loadSettings(), args.account);
      const { monthlyLimit = DEFAULT_MONTHLY_LIMIT } = computerSettings();
      return {
        monthlyLimit,
        usedCents: account.ownKey
          ? null
          : await account.client.sandboxes.spend().then(
              (spend) => spend.usedCents,
              () => null,
            ),
      };
    },
    ({ monthlyLimit, usedCents }) => {
      console.log(
        monthlyLimit === null
          ? "No limit: approved sandboxes never ask because of cost."
          : `Approved sandboxes run without asking up to $${monthlyLimit} a month on a Gitterm account.`,
      );
      if (usedCents !== null) console.log(`Used this month: ${dollars(usedCents)}`);
    },
  );
}

export async function runSandboxCreate(
  args: Common & {
    name?: string;
    purpose?: string;
    lifetime?: number;
    machine?: string;
    public?: boolean;
    snapshot?: string;
    session?: string;
    dir?: string;
    yes?: boolean;
    always?: boolean;
  },
) {
  try {
    allowed(args.dir);
    const { client, settings, account } = await clientFor(args);
    const summary = describeSandboxAccount(account);
    let listed: ReturnType<typeof listSandboxMachines> | undefined;
    const offers = () => (listed ??= listSandboxMachines(account));
    // `windows` becomes `windows-medium`, so what the user approves is one machine.
    const named =
      args.machine && (findSandboxMachine(await offers(), args.machine)?.key ?? args.machine);
    // Where previews are always private there is nothing to approve.
    const publicPreviews =
      (args.public ?? settings.publicPreviews) === true &&
      client.capabilities.previews !== "private" &&
      client.capabilities.previews !== "none";
    const project = await checkout(args.dir);
    // A sandbox starts from the newest setup snapshot saved for this checkout, unless told
    // which one, or `none`.
    const snapshots = snapshotsOn(settings, client, account)
      ? await client.setupSnapshots(project)
      : [];
    if (
      args.snapshot &&
      args.snapshot !== "none" &&
      !snapshots.some((item) => item.record.snapshotId === args.snapshot)
    )
      throw new Error(
        `No setup snapshot ${args.snapshot} for this checkout. See \`gitterm sandbox snapshot list\`, or pass --snapshot none.`,
      );
    const startFrom =
      args.snapshot === "none" || (named && !args.snapshot)
        ? null
        : (args.snapshot ??
          snapshots.find((item) => item.record.project === project)?.record.snapshotId ??
          null);
    // A snapshot starts on the machine it was saved on. When nobody knows which, the user approves
    // that one snapshot, never a machine.
    const machine =
      named || (startFrom ? await client.snapshotMachine(startFrom) : ACCOUNT_DEFAULT);
    const approval =
      machine === ACCOUNT_DEFAULT
        ? machine
        : machine
          ? machineApproval(await offers(), machine)
          : startFrom!;
    const what = !machine
      ? ` from setup snapshot ${startFrom}, on the machine it was saved on (this computer doesn't know which),`
      : approval === ACCOUNT_DEFAULT
        ? ""
        : ` on ${describeScope(approval)}`;
    // Public previews ask every time, so that question replaces the routine one.
    const askPublic = args.public === true && publicPreviews && !settings.publicPreviews;
    await approve(
      args,
      `Create a billable sandbox${what} charged to ${summary.chargedTo}${askPublic ? ", with every preview public to anyone with its URL" : ""}?`,
      askPublic ? undefined : `${account.name}/${approval}`,
      account,
    );
    await guarded(
      args,
      "Creating sandbox...",
      async () => {
        const record = await client
          .create({
            name: args.name,
            ...(named ? { machine: named } : {}),
            purpose: args.purpose,
            project,
            sessionId: args.session ?? null,
            lifetimeMinutes: args.lifetime,
            publicPreviews,
            ...(startFrom ? { snapshot: startFrom } : {}),
          })
          .catch((error: unknown) => {
            if (startFrom && error instanceof Error)
              error.message = `${error.message} It was to start from setup snapshot ${startFrom}: retry with --snapshot none, and delete the snapshot if it is gone or broken.`;
            throw error;
          });
        return {
          ...record,
          startedFrom: startFrom,
          projectDir: projectDir(record.macOS ? "/Users/Shared/gitterm" : client.home),
        };
      },
      (record) =>
        success(
          `Sandbox ${chalk.bold(record.id)} (${record.account}) expires ${record.expiresAt ?? "-"}${record.startedFrom ? `, from setup snapshot ${record.startedFrom}` : ""}`,
        ),
    );
  } catch (error) {
    handleError(error, args.json);
  }
}

export async function runSandboxList(args: Common) {
  await guarded(
    args,
    "Listing sandboxes...",
    async () => (await clientFor(args)).client.list(),
    (records) => {
      const live = records.filter((record) => record.state !== "terminated");
      if (!live.length) return console.log("No live sandboxes.");
      for (const record of live) {
        const age = record.createdAt
          ? Math.round((Date.now() - Date.parse(record.createdAt)) / 60_000)
          : null;
        const label = record.repo ?? (record.project && path.basename(record.project));
        const repo = label ? `  ${chalk.dim(label)}` : "";
        console.log(
          `${chalk.bold(record.id)}  ${record.state}  ${record.account}${record.machine && record.machine !== ACCOUNT_DEFAULT ? `/${record.machine}` : ""}  "${record.name}"${repo}  age ${age ?? "?"} min  expires ${record.expiresAt ?? "-"}`,
        );
      }
    },
  );
}

export async function runSandboxSync(
  args: Common & { sandboxId: string; dir?: string; yes?: boolean; always?: boolean },
) {
  try {
    allowed(args.dir);
    const { client, settings } = await clientFor(args);
    const captured = await captureSource(await checkout(args.dir), {
      exclude: settings.exclude,
      maxBytes: sourceLimitBytes(settings.maxSourceMiB),
    });
    const { snapshot } = captured;
    if (!args.json) {
      console.error(
        `${snapshot.files.length} files (${snapshot.bytes} bytes) from ${snapshot.root}`,
      );
      console.error(
        `modified ${snapshot.modified.length}, untracked ${snapshot.untracked.length}, deleted ${snapshot.deleted.length}`,
      );
      for (const item of snapshot.excluded)
        console.error(chalk.dim(`excluded ${item.path} (${item.reason})`));
    }
    await approve(
      args,
      `Upload this checkout to sandbox ${args.sandboxId}?`,
      client.identity.account,
    );
    await guarded(
      args,
      "Uploading...",
      () => client.sync(refOf(client, args.sandboxId), captured),
      (result) =>
        success(
          `Snapshot ${result.snapshot.id} (sha256 ${result.snapshot.digest}) verified in the sandbox`,
        ),
    );
  } catch (error) {
    handleError(error, args.json);
  }
}

export async function runSandboxExec(
  args: Common & {
    sandboxId: string;
    command: string;
    cwd?: string;
    timeout?: number;
    wait?: number;
    background?: boolean;
    secretEnv?: string[];
    session?: string;
    dir?: string;
    yes?: boolean;
  },
) {
  try {
    allowed(args.dir);
    const { client, settings } = await clientFor(args);
    const env = await envFileVars(settings, args.dir);
    const names = args.secretEnv ?? [];
    if (names.length) {
      await approve(
        args,
        `Pass ${names.join(", ")} from this machine to sandbox ${args.sandboxId}?`,
      );
      for (const name of names) {
        const value = process.env[name];
        if (value === undefined) throw new Error(`Local environment variable ${name} is not set`);
        env[name] = value;
      }
    }
    await guarded(
      args,
      "Running...",
      async () =>
        exitWithJob(
          await client.exec(refOf(client, args.sandboxId), {
            command: args.command,
            cwd: args.cwd,
            timeoutMinutes: args.timeout,
            env,
            sessionId: args.session,
            waitMs: args.background ? 0 : (args.wait ?? 60) * 1000,
          }),
        ),
      printJob,
    );
  } catch (error) {
    handleError(error, args.json);
  }
}

export async function runSandboxJob(
  args: Common & {
    sandboxId: string;
    jobId: string;
    offset?: number;
    limit?: number;
    wait?: number;
    dir?: string;
  },
) {
  await guarded(
    args,
    "Reading job...",
    async () => {
      // Reading a job resumes a paused sandbox.
      allowed(args.dir);
      const { client } = await clientFor(args);
      const ref = refOf(client, args.sandboxId);
      return exitWithJob(
        args.wait && args.offset === undefined
          ? await client.wait(ref, args.jobId, args.wait * 1000)
          : await client.job(ref, args.jobId, { offset: args.offset, limit: args.limit }),
      );
    },
    printJob,
  );
}

export async function runSandboxCancel(
  args: Common & { sandboxId: string; jobId: string; dir?: string },
) {
  await guarded(
    args,
    "Cancelling...",
    async () => {
      // Cancelling resumes a paused sandbox; destroying it needs no resume.
      allowed(args.dir);
      const { client } = await clientFor(args);
      return client.cancel(refOf(client, args.sandboxId), args.jobId);
    },
    printJob,
  );
}

export async function runSandboxPreview(
  args: Common & {
    sandboxId: string;
    port: number;
    command?: string;
    name?: string;
    cwd?: string;
    public?: boolean;
    serve?: boolean;
    dir?: string;
    yes?: boolean;
  },
) {
  try {
    allowed(args.dir);
    const { client, settings } = await clientFor(args);
    if (args.public === true && !settings.publicPreviews)
      await approve(args, `Make port ${args.port} of this sandbox public to anyone with its URL?`);
    const spin = startSpinner("Waiting for the preview...", args.json);
    const preview = await client
      .preview(refOf(client, args.sandboxId), {
        port: args.port,
        public: args.public,
        name: args.name,
        command: args.command,
        cwd: args.cwd,
        env: args.command ? await envFileVars(settings, args.dir) : undefined,
      })
      .finally(() => spin?.stop());
    // Access headers stay in this process; JSON output omits them.
    const { access: _access, ...visible } = preview;
    if (args.json && !args.serve) return printJson(visible);
    console.log(
      `${preview.ready ? chalk.green("ready") : chalk.yellow("not answering")}  ${preview.url}  (${preview.public ? "public" : preview.viaGitterm ? "private: sign in to Gitterm" : "private"}, unauthenticated status ${preview.unauthenticatedStatus ?? "-"})`,
    );
    if (args.serve) {
      if (preview.public) return;
      const proxy = await startPreviewProxy(preview.access);
      console.log(`Local URL (until you press Ctrl-C): ${proxy.url}`);
      await new Promise<void>((resolve) => process.once("SIGINT", resolve));
      await proxy.close();
    }
  } catch (error) {
    handleError(error, args.json);
  }
}

export async function runSandboxArtifact(
  args: Common & { sandboxId: string; jobId: string; path: string; dir?: string },
) {
  await guarded(
    args,
    "Downloading...",
    async () => {
      allowed(args.dir);
      const { client } = await clientFor(args);
      return client.fetchArtifact(refOf(client, args.sandboxId), args.path, { jobId: args.jobId });
    },
    (artifact) =>
      success(
        `${artifact.remotePath} -> ${artifact.localPath}\nsha256 ${artifact.sha256} (${artifact.bytes} bytes, matches the sandbox file)`,
      ),
  );
}

export async function runSandboxApply(
  args: Common & {
    sandboxId: string;
    artifact: string;
    target: string;
    yes?: boolean;
    always?: boolean;
  },
) {
  try {
    const { client } = await clientFor(args);
    // The baseline is the snapshot the producing job ran on, not the latest sync.
    await guarded(
      args,
      "Applying...",
      () =>
        client.applyArtifact(refOf(client, args.sandboxId), {
          localPath: args.artifact,
          target: args.target,
          // The checkout written to is the one that decides.
          beforeWrite: async (plan) => {
            allowed(plan.root);
            await approve(
              { ...args, dir: plan.root },
              `Write ${plan.target} in ${plan.root} (from job ${plan.jobId})?`,
              client.identity.account,
            );
          },
        }),
      (applied) => success(`Applied ${applied.path} from job ${applied.jobId}`),
    );
  } catch (error) {
    handleError(error, args.json);
  }
}

/** The sandbox named, or one picked from a list, as `gitterm workspace` commands do. */
async function sandboxFor(
  args: Common & { sandboxId?: string },
  client: SandboxClient,
  state?: SandboxRecord["state"],
): Promise<string> {
  if (args.sandboxId) return args.sandboxId;
  if (args.json || !process.stdin.isTTY)
    throw new Error("Name a sandbox id: `gitterm sandbox list` shows them.");
  const offered = (await client.list()).filter((record) =>
    state ? record.state === state : record.state !== "terminated",
  );
  if (!offered.length) throw new Error(`You have no ${state ?? "live"} sandboxes.`);
  return offered[
    await choose(
      "Which sandbox?",
      offered.map((record) => `${record.name}  ${chalk.dim(`${record.state} · ${record.id}`)}`),
    )
  ]!.id;
}

export async function runSandboxResume(args: Common & { sandboxId?: string; dir?: string }) {
  try {
    allowed(args.dir);
    const { client } = await clientFor(args);
    const sandboxId = await sandboxFor(args, client, "paused");
    await guarded(
      args,
      "Resuming sandbox...",
      async () => ({
        ...(await client.resume(refOf(client, sandboxId))),
        filesKept: client.capabilities.pause === "stateful",
      }),
      (record) =>
        success(
          `Sandbox ${record.id} resumed${record.filesKept ? "." : ". This provider discarded its files and processes while paused: sync again before running commands."}`,
        ),
    );
  } catch (error) {
    handleError(error, args.json);
  }
}

export async function runSandboxPause(args: Common & { sandboxId?: string }) {
  try {
    const { client } = await clientFor(args);
    const sandboxId = await sandboxFor(args, client, "running");
    await guarded(
      args,
      "Pausing sandbox...",
      () => client.pause(refOf(client, sandboxId)),
      (record) => success(`Sandbox ${record.id} paused. Its files are kept; using it resumes it.`),
    );
  } catch (error) {
    handleError(error, args.json);
  }
}

/** `--name` sets the name as given; an activity names it after what it is for now. */
export async function runSandboxRename(
  args: Common & { sandboxId: string; activity?: string; name?: string },
) {
  await guarded(
    args,
    "Renaming...",
    async () => {
      if (!args.name && !args.activity) throw new Error("Give an activity, or --name.");
      const { client } = await clientFor(args);
      const ref = refOf(client, args.sandboxId);
      return client.rename(ref, args.name ?? { activity: args.activity });
    },
    (record) =>
      success(
        record.applied
          ? `Sandbox ${record.id} is now "${record.name}".`
          : `The user named sandbox ${record.id} "${record.name}", so it keeps that name.`,
      ),
  );
}

/** The account's setup snapshots for this checkout, or why it has none. */
export async function runSandboxSnapshotList(args: Common & { dir?: string }) {
  await guarded(
    args,
    "Reading setup snapshots...",
    async () => {
      const { client, settings, account } = await clientFor(args);
      if (!snapshotsOn(settings, client, account))
        return {
          enabled: false,
          effect: null,
          snapshots: [],
          reason:
            settings.snapshots !== true
              ? `Setup snapshots are off. Set "snapshots": true in ${sandboxSettingsPath()} to use them.`
              : `${client.identity.provider} sandboxes on this account cannot be saved as setup snapshots, or the account starts every sandbox from its own snapshot.`,
        };
      return {
        enabled: true,
        // "pauses": saving pauses the sandbox briefly. "stops": the sandbox is gone after.
        effect: client.snapshotEffect,
        snapshots: await client.setupSnapshots(await checkout(args.dir)),
      };
    },
    (result) => {
      if (!result.enabled) return console.log(result.reason);
      if (!result.snapshots.length) return console.log("No setup snapshots for this checkout.");
      for (const { record, changed } of result.snapshots)
        console.log(
          `${chalk.bold(record.snapshotId)}  "${record.label}"  ${record.project ? "this checkout" : "any project"}  saved ${record.createdAt}${record.note ? `  ${record.note}` : ""}${changed.length ? chalk.yellow(`  out of date: ${changed.join(", ")}`) : ""}`,
        );
    },
  );
}

export async function runSandboxSnapshotSave(
  args: Common & {
    sandboxId: string;
    label: string;
    note?: string;
    anyProject?: boolean;
    replace?: string;
    dir?: string;
  },
) {
  await guarded(
    args,
    "Saving setup snapshot...",
    async () => {
      allowed(args.dir);
      const { client, settings, account } = await clientFor(args);
      if (!snapshotsOn(settings, client, account))
        throw new Error(
          `Setup snapshots are not available: turn them on with "snapshots": true in ${sandboxSettingsPath()}, on a provider that can save them.`,
        );
      const saved = await client.saveSetupSnapshot(refOf(client, args.sandboxId), {
        label: args.label,
        project: args.anyProject ? null : await checkout(args.dir),
        note: args.note,
        replace: args.replace,
      });
      return { ...saved, sandboxStopped: client.snapshotEffect === "stops" };
    },
    (saved) =>
      success(
        [
          `Saved setup snapshot ${saved.record.snapshotId} "${saved.record.label}"`,
          saved.replaced
            ? saved.leftover
              ? `It replaces ${saved.replaced}, which could not be deleted: delete it in the provider account.`
              : `Deleted ${saved.replaced}, which it replaces.`
            : "",
          saved.sandboxStopped
            ? `The provider stopped sandbox ${args.sandboxId} to save it: create a new one to continue.`
            : "",
        ]
          .filter(Boolean)
          .join(". "),
      ),
  );
}

export async function runSandboxSnapshotDelete(args: Common & { snapshotId: string }) {
  await guarded(
    args,
    "Deleting setup snapshot...",
    async () => (await clientFor(args)).client.deleteSetupSnapshot(args.snapshotId),
    (record) => success(`Deleted setup snapshot ${record.snapshotId} "${record.label}"`),
  );
}

export async function runSandboxDelete(args: Common & { sandboxId?: string; yes?: boolean }) {
  try {
    const { client } = await clientFor(args);
    const sandboxId = await sandboxFor(args, client);
    // An agent deletes what it created; a person is asked, as for a workspace.
    if (
      process.stdin.isTTY &&
      !args.json &&
      !args.yes &&
      !(await confirm(`Delete sandbox ${chalk.bold(sandboxId)}? This cannot be undone.`))
    )
      throw new Error("Not deleted. Pass --yes to skip this question.");
    await guarded(
      args,
      "Deleting sandbox...",
      () => client.destroy(refOf(client, sandboxId)),
      (record) => success(`Sandbox ${record.id} deleted (confirmed with the provider).`),
    );
  } catch (error) {
    handleError(error, args.json);
  }
}

// ---------- gitterm sandbox setup ----------

type DirectProvider = {
  provider: string;
  name: string;
  /** The variable its own tools read the credential from. */
  env: string;
  /** What the provider calls the credential, when it isn't an API key. */
  credential?: string;
  /** What else an account needs, asked in the same words for every provider. */
  fields?: { key: string; label: string; example?: string }[];
};

/** Providers a sandbox account can use with your own key. Railway is deprecated. */
const DIRECT: readonly DirectProvider[] = [
  { provider: "e2b", name: "E2B", env: "E2B_API_KEY" },
  { provider: "daytona", name: "Daytona", env: "DAYTONA_API_KEY" },
  {
    provider: "vercel",
    name: "Vercel",
    env: "VERCEL_TOKEN",
    credential: "access token",
    fields: [
      { key: "teamId", label: "team ID", example: "team_…" },
      { key: "projectId", label: "project ID", example: "prj_…" },
    ],
  },
  { provider: "boat", name: "Boat", env: "BOAT_API_KEY" },
  { provider: "exedev", name: "exe.dev", env: "EXEDEV_API_KEY" },
  {
    provider: "modal",
    name: "Modal",
    env: "MODAL_TOKEN_SECRET",
    credential: "token secret",
    fields: [{ key: "tokenId", label: "token ID", example: "ak-…" }],
  },
  {
    provider: "blaxel",
    name: "Blaxel",
    env: "BL_API_KEY",
    fields: [{ key: "workspace", label: "workspace name" }],
  },
  { provider: "namespace", name: "Namespace", env: "NSC_TOKEN", credential: "token" },
  { provider: "boxd", name: "boxd", env: "BOXD_API_KEY" },
  { provider: "instabox", name: "InstaBox", env: "INSTABOX_API_KEY" },
  { provider: "computesdk", name: "ComputeSDK", env: "COMPUTE_API_KEY" },
];

/** Account fields; everything else in the settings applies to every account. */
const OPTION_KEYS = [
  "limits",
  "exclude",
  "maxSourceMiB",
  "publicPreviews",
  "snapshots",
  "envFiles",
];

/**
 * The settings file's contents with `account` as the selected account, keeping the settings
 * and any other accounts already there. `account` holds the fields setup asked about (an
 * undefined one is cleared); the rest of an account of the same kind under `name` stays.
 */
function withAccount(name: string, account: Partial<Record<string, unknown>>) {
  const current = (loadSandboxSettingsFile() ?? {}) as Record<string, unknown>;
  const options = Object.fromEntries(
    Object.entries(current).filter(([key]) => OPTION_KEYS.includes(key)),
  );
  const accounts = { ...(current.accounts as Record<string, SandboxAccountConfig> | undefined) };
  if (!current.accounts) {
    // One account written inline: keep it, under its name, next to the new one.
    const inline = Object.fromEntries(
      Object.entries(current).filter(([key]) => !OPTION_KEYS.includes(key) && key !== "account"),
    ) as SandboxAccountConfig;
    if (Object.keys(inline).length) accounts[inline.provider ?? "gitterm"] = inline;
  }
  const changed = Object.fromEntries(
    Object.entries(account).filter(([, value]) => value !== undefined),
  ) as SandboxAccountConfig;
  const before = accounts[name];
  accounts[name] = (
    before && isOwnKey(before) === isOwnKey(changed)
      ? Object.fromEntries(
          Object.entries({ ...before, ...account }).filter(([, value]) => value !== undefined),
        )
      : changed
  ) as SandboxAccountConfig;
  return { ...options, account: name, accounts };
}

/**
 * Checks the account with GitTerm or the provider, then saves it (and a pasted `key`) as the
 * selected account. A failed check writes nothing, so the account that worked before stays.
 */
async function saveAccount(name: string, account: Record<string, unknown>, key?: string) {
  const settings = withAccount(name, key ? { ...account, apiKey: key } : account);
  const resolved = await resolveSandboxAccount(settings, name);
  const summary = describeSandboxAccount(resolved);
  if (summary.credentialPresent) {
    const spin = startSpinner("Checking the account...");
    await createSandboxBackend(resolved)
      .check()
      .finally(() => spin?.stop());
  }
  if (key)
    settings.accounts[name] = {
      ...settings.accounts[name],
      apiKey: `{file:${await saveKey(name, key)}}`,
    } as SandboxAccountConfig;
  const file = sandboxSettingsPath();
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(settings, null, 2)}\n`);
  const provider =
    DIRECT.find((item) => item.provider === summary.provider)?.name ?? summary.provider;
  success(`Sandboxes run on ${provider}, charged to ${summary.chargedTo}. Saved in ${file}.`);
  if (!summary.credentialPresent)
    warn(`The key is missing (${summary.credentialSource}). Sandboxes fail until it is there.`);
  console.log("Restart your agents so they use it.");
}

/** Saves a pasted key in a file only the user can read; the settings point at it. */
async function saveKey(name: string, key: string): Promise<string> {
  const dir = path.join(path.dirname(sandboxSettingsPath()), "keys");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, name);
  await writeFile(file, `${key}\n`, { mode: 0o600 });
  await chmod(file, 0o600);
  return file;
}

/** Sandboxes on the user's GitTerm plan: signs in if needed, then the provider and size. */
async function gittermAccount(): Promise<{ name: string; account: Record<string, unknown> }> {
  // With no login at all, creating the client throws: that is "not signed in" too.
  if (
    !(await Promise.resolve()
      .then(() => createGittermClient().auth.status())
      .then(
        () => true,
        () => false,
      ))
  ) {
    if (
      !(await confirm(
        "Sign in to Gitterm now? New here? Create a free account on the same page.",
        true,
      ))
    )
      throw new Error(
        "Sandboxes on your Gitterm account need a Gitterm login. Run `gitterm login`, then try again.",
      );
    await signIn(
      process.env.GITTERM_SERVER_URL ??
        (await loadConfig())?.serverUrl ??
        DEFAULT_GITTERM_SERVER_URL,
    );
  }
  const client = createGittermClient();
  const offered = await client.sandboxes.providers();
  if (!offered.providers.length)
    throw new Error("This Gitterm server offers no sandboxes to your account.");
  const providers = [...offered.providers].sort(
    (a, b) => Number(b === offered.default) - Number(a === offered.default),
  );
  let provider: string | undefined;
  if (providers.length > 1) {
    const picked =
      providers[
        await choose(
          "Which provider should run them?",
          providers.map((key) => (key === offered.default ? `${key} (the default)` : key)),
        )
      ]!;
    if (picked !== offered.default) provider = picked;
  }
  const selected = providers.find((key) => key === (provider ?? offered.default)) ?? providers[0]!;
  // Servers older than the machine list only take a typed size.
  const machines = await client.sandboxes.machines(selected).catch(() => []);
  const size = machines.length
    ? machines[
        (await choose("Which machine should run sandboxes?", [
          "Account default (allow the agent to choose)",
          ...machines.map((m) =>
            [
              m.name,
              m.vcpus && `${m.vcpus} vCPU`,
              m.memoryGb && `${m.memoryGb} GB`,
              m.priceMicrosPerHour != null ? `$${m.priceMicrosPerHour / 1e6}/hour` : null,
              m.description,
            ]
              .filter(Boolean)
              .join(" · "),
          ),
        ])) - 1
      ]?.key
    : await ask("Machine size, such as small or medium (Enter for the default):");
  return {
    name: "gitterm",
    // What was asked; undefined clears it (the server's default provider, the plan's size).
    account: {
      // The server marks it a GitTerm account: { provider: "e2b" } alone is E2B's CLI login.
      serverUrl: client.serverUrl,
      provider: machines.some((m) => m.key === size) ? selected : provider,
      size: size || undefined,
    },
  };
}

/** Sandboxes on the user's own provider account: its CLI login, a pasted key, or a variable. */
async function directAccount(): Promise<{
  name: string;
  account: Record<string, unknown>;
  key?: string;
}> {
  const {
    provider,
    name,
    env,
    credential = "API key",
    fields = [],
  } = DIRECT[
    await choose(
      "Which provider?",
      DIRECT.map((item) => item.name),
    )
  ]!;
  const keyName = `${name} ${credential}`;
  // The credential is always asked about: none set means the provider CLI's login.
  const account: Record<string, unknown> = { provider, apiKey: undefined, apiKeyEnv: undefined };
  let key: string | undefined;
  const login = (CLI_LOGIN_PROVIDERS as readonly string[]).includes(provider)
    ? await cliLogin(provider)
    : undefined;
  const how =
    (await choose(`How should Gitterm get your ${keyName}?`, [
      ...(login ? [`Use your ${login.source}`] : []),
      "Paste it now (saved in a file only you can read)",
      `From an environment variable, such as ${env}`,
    ])) - (login ? 1 : 0);
  if (how === 0) {
    key = await ask(`${keyName}:`, { hidden: true });
    if (!key) throw new Error("No key was given.");
  } else if (how === 1) {
    const variable = await ask("Environment variable:", { fallback: env });
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable))
      throw new Error(`${variable} is not an environment variable name.`);
    account.apiKey = `{env:${variable}}`;
    if (!process.env[variable])
      warn(`${variable} is not set in this shell. Set it where your agents start.`);
  }
  for (const field of fields) {
    account[field.key] = await ask(
      `${name} ${field.label}${field.example ? ` (${field.example})` : ""}:`,
    );
    if (!account[field.key]) throw new Error(`${name} sandboxes need a ${field.label}.`);
  }
  if (provider === "computesdk") {
    // Without an order ComputeSDK uses the organization's saved routing, credits included.
    // An order bypasses that and uses the provider keys connected to the organization.
    const order = await ask(
      "Providers to use, in order, with your connected provider keys, such as e2b, daytona (Enter for your saved routing in ComputeSDK Settings):",
    );
    const providerOrder = order
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    // Undefined, not left out, so Enter clears an order saved before.
    account.providerOrder = providerOrder.length ? providerOrder : undefined;
  }
  if (provider === "exedev") {
    if (
      !(await confirm(
        "exe.dev never deletes a sandbox by itself: one left behind by a crash keeps running, and billing, until you destroy it. Accept that?",
      ))
    )
      throw new Error("exe.dev sandboxes need that accepted.");
    account.allowUnboundedLifetime = true;
  }
  return { name: provider, account, key };
}

/** Sets up the user's own provider account. Used by `gitterm setup` too. */
export async function setUpOwnProvider() {
  const { name, account, key } = await directAccount();
  await saveAccount(name, account, key);
}

/** Asks where sandboxes run and writes the settings, so nobody edits the file by hand. */
export async function runSandboxSetup() {
  try {
    if (!process.stdin.isTTY)
      throw new Error(
        `Run \`gitterm sandbox setup\` in a terminal, or edit ${sandboxSettingsPath()}.`,
      );
    const where = await choose("Where should sandboxes run?", [
      "On your Gitterm account: no provider account needed",
      `On your own provider account (${DIRECT.map((item) => item.name).join(", ")}), billed by them`,
    ]);
    const { name, account, key } =
      where === 0 ? { ...(await gittermAccount()), key: undefined } : await directAccount();
    await saveAccount(name, account, key);
  } catch (error) {
    handleError(error);
  }
}
