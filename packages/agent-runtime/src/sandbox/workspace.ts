import { OOM_COUNT_SHELL, oomDetectedShell } from "./oom";
import {
  SANDBOX_PROVIDER_PROFILES,
  SandboxProviderError,
  shellQuote,
  type SandboxCreateInput,
  type SandboxPreviewAccess,
  type SandboxTransport,
} from "./types";

/** A file the agent needs. `~/` is the sandbox user's `$HOME`. */
export type WorkspaceFile = {
  path: string;
  contentBase64: string;
  mode?: number;
  /** Below the checkout rather than an absolute or `~/` path. */
  relativeToRepo?: boolean;
};

export type WorkspacePlan = {
  create: Omit<SandboxCreateInput, "resumeCommand">;
  /** Use this existing sandbox instead of creating one; it is never deleted on failure. */
  existingId?: string;
  /** Installs the agent on a plain image. Skipped when starting from a snapshot. */
  setupCommands?: string[];
  /** The checkout's directory name below the provider's workspace root. */
  name: string;
  checkout?: {
    /** Run first, from the home directory, e.g. to configure git credentials. */
    auth?: string;
    /** Clones (or, from a snapshot, refreshes) the repository, run in the checkout directory. */
    command: string;
    /**
     * Write files in the agents' own directories during the clone. Set it only for a machine
     * known to be new: a saved or borrowed disk may hold symlinks from those directories into
     * the checkout, and the transport's own config can name a snapshot this plan doesn't show.
     */
    filesDuringClone?: boolean;
  };
  files: WorkspaceFile[];
  /** Blocking setup run in the checkout before the agent starts. */
  beforeAgent?: string;
  /** Run before the agent starts; its trimmed output is the agent's access credential. */
  accessCredentialCommand?: string;
  serve: { command: string; port: number };
  /** Started detached once the agent answers. */
  postStart?: string;
};

export type WorkspaceSetupStage =
  | "create"
  | "install"
  | "clone"
  | "before-agent"
  | "credential"
  | "start";

/** A step that failed, with the end of its output (never a credential's). */
export class WorkspaceSetupError extends Error {
  constructor(
    readonly stage: WorkspaceSetupStage,
    readonly output: string,
    options?: ErrorOptions,
  ) {
    super(`Workspace ${stage} failed${output ? `: ${output}` : ""}`, options);
    this.name = "WorkspaceSetupError";
  }
}

export type WorkspaceSetupHooks = {
  /** Wraps each step, e.g. to log its timing. */
  step?: <T>(name: string, run: () => Promise<T>) => Promise<T>;
  /** Called with the sandbox's id as soon as it exists, before any setup, even if creating it failed. */
  created?: (id: string) => Promise<void>;
};

export type ProvisionedWorkspace = {
  id: string;
  directory: string;
  preview: SandboxPreviewAccess;
  accessCredential?: string;
  startedAt: string | null;
};

const RESUME_SCRIPT = '"$HOME/.gitterm/resume.sh"';
/** Process group of the running agent, so a workspace on a borrowed sandbox can stop it. */
const AGENT_PID = '"$HOME/.gitterm/agent.pid"';
const AGENT_EXIT = '"$HOME/.gitterm/agent.exit"';
const AGENT_OOM = '"$HOME/.gitterm/agent.oom"';
/** The label that keeps the agent's port, to find its new URL after a resume. */
export const AGENT_PORT_LABEL = "gitterm_agent_port";

/**
 * Agents installed by setup commands live in `~/.local/bin` (see `npmInstallCommand` in
 * `@gitterm/schema/agent-install`), so every agent command runs with it first on PATH.
 */
const withLocalBin = (command: string) => `export PATH="$HOME/.local/bin:$PATH"; ${command}`;

export function workspaceDirectory(transport: SandboxTransport, name: string): string {
  return `${SANDBOX_PROVIDER_PROFILES[transport.provider].workspaceRoot}/${name}`;
}

/**
 * Shell that clones a repository into the current, empty directory and checks out a pinned
 * commit. Git credentials must be set up before it runs.
 *
 * It fetches every branch's history but only the file contents the checkout needs, and falls
 * back to a plain clone where git or the server can't. Git fetches older contents when a
 * command asks for them, so pass `partial: false` when the credentials won't outlive the clone.
 */
export function cloneCommand(input: {
  url: string;
  /** A branch or tag; the default branch when omitted. */
  ref?: string;
  baseCommit?: string;
  partial?: boolean;
}): string {
  const target = `${input.ref ? `--branch ${shellQuote(input.ref)} ` : ""}${shellQuote(input.url)} .`;
  const sha = input.baseCommit ? shellQuote(input.baseCommit) : "";
  return [
    "export GIT_TERMINAL_PROMPT=0",
    // Clears up after the first attempt only in a directory that was empty before it. In any
    // other, git refuses to clone and says so.
    input.partial === false
      ? `git clone ${target}`
      : `{ [ -z "$(ls -A)" ] && { git clone --filter=blob:none ${target} || { find . -mindepth 1 -maxdepth 1 -exec rm -rf {} +; false; }; }; } || git clone ${target}`,
    ...(sha
      ? [
          `{ GIT_NO_LAZY_FETCH=1 git cat-file -e ${sha}^{commit} 2>/dev/null || git fetch --depth 1 origin ${sha}; }`,
          `git checkout --detach ${sha}`,
        ]
      : []),
  ].join(" && ");
}

/** The end of a command's output: git and friends put the reason last. */
export function lastLines(text: string): string {
  return text.trim().split("\n").slice(-3).join(" ").slice(-500);
}

/** Runs a command in the background, in its own process group where the image has `setsid`. */
const detached = (command: string, log: string) => {
  const run = `bash -lc ${shellQuote(command)} > ${log} 2>&1 </dev/null &`;
  return `if command -v setsid >/dev/null 2>&1; then nohup setsid ${run} else nohup ${run} fi`;
};

/**
 * Starts the agent once: a resume runs this again, so it does nothing when the port answers.
 * Supervises the agent in a subshell inside the detached process group so unexpected exits and
 * kernel OOM kills (SIGKILL / cgroup oom_kill) are recorded to `$HOME/.gitterm/agent.{exit,oom}`
 * and `/tmp/agent-server.log`.
 */
export function startAgentCommand(serve: { command: string; port: number }, directory: string) {
  const answers = `bash -c ${shellQuote(`exec 3<>/dev/tcp/127.0.0.1/${serve.port}`)} 2>/dev/null`;
  const supervised = [
    OOM_COUNT_SHELL,
    "_ob=$(oom_count)",
    `(${withLocalBin(serve.command)})`,
    "_ec=$?",
    `printf "%s\\n" "$_ec" > ${AGENT_EXIT}`,
    "_oa=$(oom_count)",
    `if ${oomDetectedShell("_ec", "_ob", "_oa", "/tmp/agent-server.log")}; then printf "1\\n" > ${AGENT_OOM}; echo "[gitterm] Agent server was killed (likely out of memory, exit $_ec). Use a larger machine size." >&2; elif [ "$_ec" -ne 0 ]; then echo "[gitterm] Agent server exited unexpectedly (exit $_ec)." >&2; fi`,
  ].join("; ");
  const start = `rm -f ${AGENT_EXIT} ${AGENT_OOM}; ${detached(supervised, "/tmp/agent-server.log")}; echo $! > ${AGENT_PID}`;
  const wait = `i=0; until ${answers}; do if [ -f ${AGENT_OOM} ]; then echo "The agent ran out of memory (exit $(cat ${AGENT_EXIT} 2>/dev/null || echo 137)). Use a larger machine size." >&2; exit 1; fi; if [ -f ${AGENT_EXIT} ]; then echo "The agent exited unexpectedly (exit $(cat ${AGENT_EXIT} 2>/dev/null || echo 1)); see /tmp/agent-server.log" >&2; exit 1; fi; i=$((i+1)); [ $i -lt 500 ] || { echo "The agent did not open port ${serve.port}; see /tmp/agent-server.log" >&2; exit 1; }; sleep 0.1; done`;
  return `cd ${shellQuote(directory)} && mkdir -p "$HOME/.gitterm" && { ${answers} || { ${start}; }; } && { ${wait}; }`;
}

async function must(
  transport: SandboxTransport,
  id: string,
  stage: WorkspaceSetupStage,
  command: string,
  options: { cwd?: string; timeoutMs?: number; env?: Record<string, string> } = {},
): Promise<string> {
  const result = await transport.run(id, command, { timeoutMs: 60_000, ...options });
  if (result.exitCode !== 0)
    throw new WorkspaceSetupError(stage, lastLines(result.stderr || result.stdout));
  return result.stdout;
}

/** Waits for every promise, then throws the first failure in order. */
async function settle(promises: Promise<unknown>[]): Promise<void> {
  const failed = (await Promise.allSettled(promises)).find(
    (result) => result.status === "rejected",
  );
  if (failed) throw failed.reason;
}

/**
 * Setup commands the clone can't run beside: a package manager installing git or the
 * certificates it needs, or a downloaded script, which may do anything.
 */
const MAY_INSTALL_GIT =
  /\b(apt|apt-get|apk|yum|dnf|microdnf|zypper|pacman|brew|nix|nix-env|conda)\b.*\b(git|ca-certificates)\b|\|\s*(sudo\s+)?(ba)?sh\b/;
const mayInstallGit = (command: string) =>
  MAY_INSTALL_GIT.test(command.replaceAll(/\\\r?\n/g, " "));

/** Directories only agents and Gitterm use, never Git. Any other file waits for the clone. */
const AGENT_DIRECTORIES = [
  "~/.agents/",
  "~/.claude/",
  "~/.codex/",
  "~/.config/opencode/",
  "~/.gitterm/",
  "~/.pi/agent/",
  "/run/gitterm/",
];

/**
 * Whether a file is surely outside the checkout, which has to stay empty until the clone and can
 * itself be in the home (`~/.claude`). A `~/` path is compared by name, because the image's home
 * can differ from the provider's.
 */
function isOutsideCheckout(file: WorkspaceFile, directory: string): boolean {
  if (file.relativeToRepo || !AGENT_DIRECTORIES.some((root) => file.path.startsWith(root)))
    return false;
  // macOS and Windows ignore case.
  const checkout = directory.toLowerCase();
  const parts = file.path.toLowerCase().split("/");
  if (parts.some((part) => part === "." || part === "..")) return false;
  if (parts[0] !== "~") return !parts.join("/").startsWith(`${checkout}/`);
  return !parts.some(
    (_, depth) => depth > 1 && checkout.endsWith(`/${parts.slice(1, depth).join("/")}`),
  );
}

/**
 * Creates the sandbox and sets up the agent: install it, check out the repository, write
 * its files, run the setup, and start it. Steps that don't depend on each other run at the
 * same time; files do only with `filesDuringClone`. As soon as one step fails, it deletes a
 * sandbox it created, which ends the others.
 */
export async function provisionWorkspace(
  transport: SandboxTransport,
  plan: WorkspacePlan,
  hooks: WorkspaceSetupHooks = {},
): Promise<ProvisionedWorkspace> {
  const step = hooks.step ?? (<T>(_name: string, run: () => Promise<T>) => run());
  const profile = SANDBOX_PROVIDER_PROFILES[transport.provider];
  const directory =
    plan.create.machine?.macModel || plan.create.machine?.macOS || plan.create.template === "macos"
      ? `/Users/Shared/gitterm/workspace/${plan.name}`
      : workspaceDirectory(transport, plan.name);
  const resume = startAgentCommand(plan.serve, directory);

  let id = plan.existingId;
  let startedAt: string | null = null;
  if (!id) {
    const created = await step("create-sandbox", () =>
      transport
        .create({
          ...plan.create,
          labels: { ...plan.create.labels, [AGENT_PORT_LABEL]: String(plan.serve.port) },
          ...(profile.resumeCommand ? { resumeCommand: resume } : {}),
        })
        .catch(async (error: unknown) => {
          // The provider made a sandbox it couldn't delete: record it so the caller deletes it.
          if (error instanceof SandboxProviderError && error.leftoverId)
            await hooks.created?.(error.leftoverId);
          throw new WorkspaceSetupError(
            "create",
            error instanceof Error ? error.message : String(error),
            { cause: error },
          );
        }),
    );
    id = created.id;
    startedAt = created.startedAt;
  }
  const sandbox = id;
  const windows = plan.create.machine?.windows === true || plan.create.machine?.size === "windows";

  // Recording the sandbox and opening its port are calls to other services, so the setup
  // doesn't wait for them. The port can be opened before the agent listens on it.
  const recorded = (async () => hooks.created?.(sandbox))();
  const previewed = (async () =>
    step("open-agent-port", () => transport.preview(sandbox, plan.serve.port)))();
  recorded.catch(() => undefined);
  previewed.catch(() => undefined);

  try {
    const setupCommands = plan.create.snapshot ? [] : (plan.setupCommands ?? []);
    const install = async () => {
      for (const command of setupCommands)
        await step("install-agent", () =>
          must(transport, sandbox, "install", withLocalBin(command), { timeoutMs: 600_000 }),
        );
    };
    const checkout = () => {
      const enter = `mkdir -p ${shellQuote(directory)} || exit`;
      if (!plan.checkout)
        return step("create-workspace-directory", () => must(transport, sandbox, "create", enter));
      const { auth, command } = plan.checkout;
      const script = [
        enter,
        ...(auth ? [`{ ${auth}\n} || exit`] : []),
        `cd ${shellQuote(directory)} || exit`,
        command,
      ].join("\n");
      return step("clone-repository", () =>
        must(transport, sandbox, "clone", script, { timeoutMs: 600_000 }),
      );
    };
    const files: WorkspaceFile[] = [
      ...plan.files,
      ...(profile.resumeCommand
        ? []
        : [
            {
              path: "~/.gitterm/resume.sh",
              contentBase64: Buffer.from(`${resume}\n`).toString("base64"),
              mode: 0o700,
            },
          ]),
    ];
    const write = (selected: WorkspaceFile[]) =>
      step("write-agent-files", () => writeFiles(transport, sandbox, selected, directory, windows));
    // A saved or borrowed disk can link an agent's directory into the checkout, so there every
    // file waits: written earlier, it could be overwritten by the clone or make it fail.
    const isNew =
      Boolean(plan.checkout?.filesDuringClone) && !plan.create.snapshot && !plan.existingId;
    const early = files.filter((file) => isNew && isOutsideCheckout(file, directory));
    const later = files.filter((file) => !early.includes(file));

    const installed = install();
    const setup = [
      installed,
      setupCommands.some(mayInstallGit) ? installed.then(checkout) : checkout(),
      ...(early.length ? [write(early)] : []),
      recorded,
    ];
    // A borrowed sandbox is not deleted, so nothing may still be running in it after a failure.
    await (plan.existingId ? settle(setup) : Promise.all(setup));
    if (later.length) await write(later);

    if (plan.beforeAgent) {
      const command = plan.beforeAgent;
      await step("before-agent-setup", () =>
        must(transport, sandbox, "before-agent", withLocalBin(command), {
          cwd: directory,
          timeoutMs: 600_000,
        }),
      );
    }
    const accessCredential = plan.accessCredentialCommand
      ? await step("capture-access-credential", () =>
          captureCredential(transport, sandbox, plan.accessCredentialCommand!, directory),
        )
      : undefined;
    // The post-start command isn't part of `resume`: it runs once, not after every resume.
    const start = plan.postStart
      ? `${resume} && { ${detached(withLocalBin(plan.postStart), "/tmp/agent-post-start.log")}; }`
      : resume;
    await step("start-agent-server", async () => {
      const result = await transport.run(sandbox, start, { timeoutMs: 120_000 });
      if (result.exitCode === 0) return;
      const log = await transport
        .run(sandbox, "tail -c 1500 /tmp/agent-server.log", { timeoutMs: 10_000 })
        .then((tail) => tail.stdout.trim())
        .catch(() => "");
      throw new WorkspaceSetupError("start", log);
    });
    return { id: sandbox, directory, preview: await previewed, accessCredential, startedAt };
  } catch (error) {
    if (plan.existingId) {
      await Promise.allSettled([recorded, previewed]);
      await stopAgent(transport, sandbox).catch(() => undefined);
    } else await Promise.allSettled([transport.destroy(sandbox), recorded]);
    throw error;
  }
}

/**
 * Bytes of commands and base64 contents in one exec. The tightest documented limits are Boat's
 * 32 KB of env per command (Gitterm's own sandboxes can run there too) and exe.dev's 64 KB
 * request, which carries the env inside its command.
 */
const BATCH_BYTES = 30 * 1024;
/** exe.dev quotes a command twice, which turns each single quote in it into 17 characters. */
const QUOTE_BYTES = 17;
const WRITE_CONCURRENCY = 4;
/** exe.dev runs a command this short in one request instead of detaching and polling it. */
const WRITE_TIMEOUT_MS = 30_000;

/**
 * Writes files in batches, one exec each, with the contents in the command's env so secrets
 * stay out of the provider's command history. A file too big for a batch goes through the file
 * API instead, as does every file on Windows, whose env and command line are too small, and
 * on Vercel, which caps env at 4 KiB and takes all the files in one request.
 */
async function writeFiles(
  transport: SandboxTransport,
  id: string,
  files: WorkspaceFile[],
  directory: string,
  windows: boolean,
) {
  const writes = files.map((file, index) => {
    const inHome = !file.relativeToRepo && file.path.startsWith("~/");
    const path = file.relativeToRepo
      ? `${directory}/${file.path}`
      : inHome
        ? file.path.slice(1)
        : file.path;
    // The shell expands the home: the image's can differ from the provider's.
    const quoted = (value: string) =>
      inHome ? `"$HOME"${value && shellQuote(value)}` : shellQuote(value || "/");
    const dir = quoted(path.slice(0, path.lastIndexOf("/")));
    const target = quoted(path);
    // Sudo only where the sandbox user can't create the directory itself.
    const prepare =
      inHome || file.relativeToRepo || path.startsWith("/tmp/")
        ? `mkdir -p ${dir}`
        : `case ${dir}/ in "$HOME"/*) mkdir -p ${dir};; *) { { mkdir -p ${dir} 2>/dev/null && [ -O ${dir} ]; } || { sudo -n mkdir -p ${dir} && sudo -n chown "$(id -u):$(id -g)" ${dir}; }; } && chmod 700 ${dir};; esac`;
    const key = `GITTERM_FILE_${index}`;
    const decode = `printf %s "$${key}" | base64 -d > ${target}`;
    const write = file.mode == null ? decode : `(umask 077; ${decode})`;
    const chmod = file.mode == null ? "" : `chmod ${file.mode.toString(8)} ${target}`;
    return { file, inHome, path, target, prepare, key, write, chmod };
  });
  type Write = (typeof writes)[number];
  const join = (commands: string[]) => [...new Set(commands.filter(Boolean))].join(" && ");
  const run = (command: string, env?: Record<string, string>) =>
    must(transport, id, "create", command, { env, timeoutMs: WRITE_TIMEOUT_MS });

  const batches: Write[][] = [];
  const uploads: Write[] = [];
  let room = 0;
  // Batches run at the same time, so of two files for one path only the last is written.
  for (const entry of new Map(writes.map((entry) => [entry.target, entry])).values()) {
    const command = `${entry.prepare}${entry.write}${entry.chmod}`;
    const bytes =
      Buffer.byteLength(command) +
      (command.split("'").length + 1) * (QUOTE_BYTES - 1) +
      entry.key.length +
      entry.file.contentBase64.length +
      16;
    if (windows || transport.provider === "vercel" || bytes > BATCH_BYTES) {
      uploads.push(entry);
      continue;
    }
    if (bytes > room) {
      batches.push([]);
      room = BATCH_BYTES;
    }
    batches.at(-1)!.push(entry);
    room -= bytes;
  }

  const upload = async () => {
    if (!uploads.length) return;
    const home =
      (await run(`${join(uploads.map(({ prepare }) => prepare))} && printf %s "$HOME"`)).trim() ||
      transport.home;
    const apiUploads: Array<{ path: string; data: Uint8Array }> = [];
    const shellUploads: Write[] = [];
    const finish: string[] = [];
    for (const entry of uploads) {
      const absolute = entry.inHome ? `${home}${entry.path}` : entry.path;
      const data = Buffer.from(entry.file.contentBase64, "base64");
      // The file API may not reach outside the home, the checkout and /tmp.
      if (
        entry.file.relativeToRepo ||
        absolute.startsWith(`${home}/`) ||
        absolute.startsWith("/tmp/")
      ) {
        apiUploads.push({ path: absolute, data });
      } else if (transport.provider === "vercel") {
        // Through /tmp, so that a secret in /run stays out of the command history here too.
        const staged = `/tmp/${entry.key}`;
        apiUploads.push({ path: staged, data });
        finish.push(`(umask 077; cat ${staged} > ${entry.target})`, `rm -f ${staged}`);
      } else {
        shellUploads.push(entry);
      }
    }
    await settle([
      apiUploads.length
        ? transport.writeFiles
          ? transport.writeFiles(id, apiUploads)
          : limited(
              apiUploads.map(
                ({ path, data }) =>
                  () =>
                    transport.writeFile(id, path, data),
              ),
            )
        : Promise.resolve(),
      limited(
        shellUploads.map(({ file, target }) => async () => {
          await run(`printf %s ${shellQuote(file.contentBase64)} | base64 -d > ${target}`);
        }),
      ),
    ]);
    const last = join([...finish, ...uploads.map((entry) => entry.chmod)]);
    if (last) await run(last);
  };
  await settle([
    limited(
      batches.map((batch) => async () => {
        await run(
          join(batch.flatMap(({ prepare, write, chmod }) => [prepare, write, chmod])),
          Object.fromEntries(batch.map(({ key, file }) => [key, file.contentBase64])),
        );
      }),
    ),
    upload(),
  ]);
}

/** Runs tasks a few at a time. After a failure no new task starts, and it throws once all stop. */
async function limited(tasks: (() => Promise<void>)[]): Promise<void> {
  const queue = [...tasks];
  await settle(
    Array.from({ length: WRITE_CONCURRENCY }, async () => {
      for (let task = queue.shift(); task; task = queue.shift())
        await task().catch((error: unknown) => {
          queue.length = 0;
          throw error;
        });
    }),
  );
}

/** Never puts the command's output in an error: it may hold the credential. */
async function captureCredential(
  transport: SandboxTransport,
  id: string,
  command: string,
  directory: string,
): Promise<string> {
  const result = await transport
    .run(id, withLocalBin(command), { cwd: directory })
    .catch(() => null);
  const credential = result?.exitCode === 0 ? result.stdout.trim() : "";
  if (!credential) throw new WorkspaceSetupError("credential", "");
  return credential;
}

/**
 * After a resume: starts the agent again on transports that don't run a resume command
 * themselves, and returns the agent's new preview where a resume changes it (Vercel). Plain
 * sandboxes have no script and no agent port, so this does nothing for them.
 */
export async function afterResume(
  transport: SandboxTransport,
  id: string,
  env?: Record<string, string>,
): Promise<SandboxPreviewAccess | undefined> {
  const profile = SANDBOX_PROVIDER_PROFILES[transport.provider];
  if (!profile.resumeCommand) {
    const result = await transport.run(id, `[ ! -f ${RESUME_SCRIPT} ] || bash ${RESUME_SCRIPT}`, {
      timeoutMs: 120_000,
      env,
    });
    if (result.exitCode !== 0)
      throw new WorkspaceSetupError("start", lastLines(result.stderr || result.stdout));
  }
  if (
    !profile.resumeChangesPreviewUrls &&
    !(transport.provider === "daytona" && id.startsWith("mac-"))
  )
    return undefined;
  const port = Number((await transport.info(id)).labels[AGENT_PORT_LABEL]);
  return port ? transport.preview(id, port) : undefined;
}

/** Stops the agent and its children, for a workspace on a sandbox it doesn't own. */
export async function stopAgent(transport: SandboxTransport, id: string): Promise<void> {
  await transport.run(
    id,
    `[ ! -f ${AGENT_PID} ] || { _p=$(cat ${AGENT_PID}); kill -- -"$_p" 2>/dev/null || kill "$_p" 2>/dev/null; rm -f ${AGENT_PID}; }`,
  );
}

export type AgentExitInfo = { exitCode: number; oom: boolean };

/**
 * How the agent server last exited, as `startAgentCommand` recorded it. `null` while it runs,
 * before it ever started, or when the sandbox cannot be reached.
 */
export async function readAgentExit(
  transport: SandboxTransport,
  id: string,
): Promise<AgentExitInfo | null> {
  const result = await transport
    .run(
      id,
      `[ -f ${AGENT_EXIT} ] || exit 0; printf "exit=%s\\n" "$(cat ${AGENT_EXIT})"; [ ! -f ${AGENT_OOM} ] || echo oom=1`,
      { timeoutMs: 10_000 },
    )
    .catch(() => null);
  const exit = result?.exitCode === 0 ? /^exit=(\d+)\s*$/m.exec(result.stdout) : null;
  if (!exit) return null;
  return { exitCode: Number(exit[1]), oom: /^oom=1\s*$/m.test(result!.stdout) };
}
