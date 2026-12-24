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

/** The end of a command's output: git and friends put the reason last. */
export function lastLines(text: string): string {
  return text.trim().split("\n").slice(-3).join(" ").slice(-500);
}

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
  const start = `rm -f ${AGENT_EXIT} ${AGENT_OOM}; if command -v setsid >/dev/null 2>&1; then nohup setsid bash -lc ${shellQuote(supervised)} > /tmp/agent-server.log 2>&1 </dev/null & else nohup bash -lc ${shellQuote(supervised)} > /tmp/agent-server.log 2>&1 </dev/null & fi; echo $! > ${AGENT_PID}`;
  // Polls every 0.2 s for the first 10 s, then every second, for about 50 s in all.
  const wait = `i=0; until ${answers}; do if [ -f ${AGENT_OOM} ]; then echo "The agent ran out of memory (exit $(cat ${AGENT_EXIT} 2>/dev/null || echo 137)). Use a larger machine size." >&2; exit 1; fi; if [ -f ${AGENT_EXIT} ]; then echo "The agent exited unexpectedly (exit $(cat ${AGENT_EXIT} 2>/dev/null || echo 1)); see /tmp/agent-server.log" >&2; exit 1; fi; i=$((i+1)); [ $i -lt 90 ] || { echo "The agent did not open port ${serve.port}; see /tmp/agent-server.log" >&2; exit 1; }; if [ $i -le 50 ]; then sleep 0.2; else sleep 1; fi; done`;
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

/**
 * Creates the sandbox and sets up the agent: install it, check out the repository, write
 * its files, run the setup, and start it. Deletes a sandbox it created if a step fails.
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

  try {
    await hooks.created?.(sandbox);
    for (const command of plan.create.snapshot ? [] : (plan.setupCommands ?? []))
      await step("install-agent", () =>
        must(transport, sandbox, "install", withLocalBin(command), { timeoutMs: 600_000 }),
      );
    // One exec for both: each is a round trip to the provider.
    const home =
      (
        await step("create-workspace-directory", () =>
          must(
            transport,
            sandbox,
            "create",
            `mkdir -p ${shellQuote(directory)} && printf %s "$HOME"`,
          ),
        )
      ).trim() || transport.home;

    const checkOut = async () => {
      if (!plan.checkout) return;
      const { auth, command } = plan.checkout;
      if (auth) await step("configure-git-auth", () => must(transport, sandbox, "clone", auth));
      await step("clone-repository", () =>
        must(transport, sandbox, "clone", command, { cwd: directory, timeoutMs: 600_000 }),
      );
    };
    const write = async (files: WorkspaceFile[]) => {
      if (files.length)
        await step("write-agent-files", () =>
          writeFiles(transport, sandbox, files, directory, home),
        );
    };
    const writeResumeScript = async () => {
      if (profile.resumeCommand) return;
      await step("write-resume-script", () =>
        must(
          transport,
          sandbox,
          "start",
          `mkdir -p "$HOME/.gitterm" && printf %s ${shellQuote(Buffer.from(`${resume}\n`).toString("base64"))} | base64 -d > ${RESUME_SCRIPT}`,
        ),
      );
    };
    // The clone mostly waits on the network, so agent files that cannot touch the checkout are
    // written meanwhile.
    if (
      plan.checkout?.filesDuringClone &&
      isOutsideCheckout("~/.gitterm/resume.sh", directory, home)
    ) {
      const safe = plan.files.filter(
        (file) => !file.relativeToRepo && isOutsideCheckout(file.path, directory, home),
      );
      // Where files are batched into one exec, splitting them would cost another round trip.
      const early = execBatchBytes(transport) && safe.length < plan.files.length ? [] : safe;
      // Both settle before a failure is thrown: nothing may still run while the sandbox is deleted.
      const results = await Promise.allSettled([checkOut(), write(early).then(writeResumeScript)]);
      for (const result of results) if (result.status === "rejected") throw result.reason;
      await write(plan.files.filter((file) => !early.includes(file)));
    } else {
      await checkOut();
      await write(plan.files);
      await writeResumeScript();
    }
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
    await step("start-agent-server", async () => {
      const result = await transport.run(sandbox, resume, { timeoutMs: 120_000 });
      if (result.exitCode === 0) return;
      const log = await transport
        .run(sandbox, "tail -c 1500 /tmp/agent-server.log", { timeoutMs: 10_000 })
        .then((tail) => tail.stdout.trim())
        .catch(() => "");
      throw new WorkspaceSetupError("start", log);
    });
    if (plan.postStart) {
      const command = plan.postStart;
      await step("run-post-start-command", () =>
        transport.run(
          sandbox,
          `nohup setsid bash -lc ${shellQuote(withLocalBin(command))} > /tmp/agent-post-start.log 2>&1 </dev/null &`,
          { cwd: directory },
        ),
      );
    }
    const preview = await step("open-agent-port", () =>
      transport.preview(sandbox, plan.serve.port),
    );
    return { id: sandbox, directory, preview, accessCredential, startedAt };
  } catch (error) {
    if (!plan.existingId) await transport.destroy(sandbox).catch(() => undefined);
    else await stopAgent(transport, sandbox).catch(() => undefined);
    throw error;
  }
}

function filePath(file: WorkspaceFile, directory: string, home: string): string {
  if (file.relativeToRepo) return `${directory}/${file.path}`;
  return file.path.startsWith("~/") ? `${home}/${file.path.slice(2)}` : file.path;
}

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

/** Whether `path` is surely outside the checkout, which can itself be in `home` (`~/.claude`). */
function isOutsideCheckout(path: string, directory: string, home: string): boolean {
  const resolved = filePath({ path, contentBase64: "" }, directory, home);
  return (
    AGENT_DIRECTORIES.some((root) => path.startsWith(root)) &&
    !path.split("/").some((part) => part === "." || part === "..") &&
    // macOS and Windows ignore case.
    !resolved.toLowerCase().startsWith(`${directory.toLowerCase()}/`)
  );
}

/** How much one exec can write, below the sandbox's argument limit; 0 where files aren't batched. */
const execBatchBytes = (transport: SandboxTransport) =>
  transport.provider === "gitterm" ? 64 * 1024 : 0;

async function writeFiles(
  transport: SandboxTransport,
  id: string,
  files: WorkspaceFile[],
  directory: string,
  home: string,
) {
  const prepared = new Set<string>();
  const writes = files.map((file, index) => {
    const path = filePath(file, directory, home);
    const dir = path.slice(0, path.lastIndexOf("/")) || "/";
    const privileged = !path.startsWith(`${home}/`) && !path.startsWith("/tmp/");
    let prepare = "";
    if (!prepared.has(dir)) {
      const target = shellQuote(dir);
      // Sudo only where the sandbox user can't create the directory itself.
      prepare = privileged
        ? `{ { mkdir -p ${target} 2>/dev/null && [ -O ${target} ]; } || { sudo -n mkdir -p ${target} && sudo -n chown "$(id -u):$(id -g)" ${target}; }; } && chmod 700 ${target}`
        : `mkdir -p ${target}`;
      prepared.add(dir);
    }
    const key = `GITTERM_FILE_${index}`;
    const decode = `printf %s "$${key}" | base64 -d > ${shellQuote(path)}`;
    const write = file.mode == null ? decode : `(umask 077; ${decode})`;
    const chmod = file.mode == null ? "" : `chmod ${file.mode.toString(8)} ${shellQuote(path)}`;
    return { file, path, privileged, prepare, key, write, chmod };
  });

  // A file too big for a batch, and every file on other providers, takes the file API instead.
  const limit = execBatchBytes(transport);
  let batch: typeof writes = [];
  let batchBytes = 0;
  const flush = async () => {
    if (!batch.length) return;
    const command = batch
      .flatMap(({ prepare, write, chmod }) => [prepare, write, chmod])
      .filter(Boolean)
      .join(" && ");
    const env = Object.fromEntries(batch.map(({ key, file }) => [key, file.contentBase64]));
    batch = [];
    batchBytes = 0;
    await must(transport, id, "create", command, { env });
  };

  for (const entry of writes) {
    const { file, path, privileged, prepare, key, write, chmod } = entry;
    const bytes =
      Buffer.byteLength(`${prepare}${write}${chmod}`) + key.length + file.contentBase64.length + 16;
    if (bytes <= limit) {
      if (batchBytes + bytes > limit) await flush();
      batch.push(entry);
      batchBytes += bytes;
      continue;
    }
    await flush();
    if (privileged) {
      const inline = `printf %s ${shellQuote(file.contentBase64)} | base64 -d > ${shellQuote(path)}`;
      await must(transport, id, "create", [prepare, inline, chmod].filter(Boolean).join(" && "));
      continue;
    }
    if (prepare) await must(transport, id, "create", prepare);
    await transport.writeFile(id, path, Buffer.from(file.contentBase64, "base64"));
    if (chmod) await must(transport, id, "create", chmod);
  }
  await flush();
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
