import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { OOM_COUNT_SHELL, oomDetectedShell } from "@gitterm/agent-runtime/sandbox/oom";
import type { SandboxBackend } from "./backend.js";

/**
 * Durable jobs. State lives in the sandbox (`~/.gitterm/jobs/<id>`), so any process holding
 * the sandbox reference can reattach: a plugin restart loses nothing.
 *
 * The command runs in its own session/process group. Cancellation and the timeout
 * signal that whole group, and status reports whether the group is actually alive.
 */

export const jobRoot = (home: string) => `${home}/.gitterm/jobs`;

export type JobStatus = "running" | "succeeded" | "failed" | "timed_out" | "cancelled" | "lost";

export type JobState = {
  id: string;
  status: JobStatus;
  /** The command's exit code. A non-zero code is a command failure, not a provider failure. */
  exitCode: number | null;
  /** True when the OS killed the job for running out of memory (cgroup oom_kill or SIGKILL exit 137). */
  oomKilled?: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  /** Whether any process of the job's group is still running in the sandbox. */
  processAlive: boolean;
  logBytes: number;
};

export type JobStartInput = {
  command: string;
  /** Absolute directory in the sandbox. */
  cwd: string;
  timeoutMs: number;
  env?: Record<string, string>;
};

const q = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

export function newJobId(): string {
  return `job_${randomBytes(10).toString("hex")}`;
}

function jobDir(backend: SandboxBackend, id: string): string {
  if (!/^job_[a-f0-9]{20}$/.test(id)) throw new Error(`Invalid job id: ${id}`);
  return `${jobRoot(backend.home)}/${id}`;
}

// BSD date (macOS) has no %N; it prints the letter instead, so fall back to whole seconds.
const NOW = "{ date -u +%Y-%m-%dT%H:%M:%S.%3NZ | grep -v N || date -u +%Y-%m-%dT%H:%M:%SZ; }";

/**
 * Liveness that ignores zombies: `kill -0` also succeeds for unreaped processes.
 * `group_alive G` checks a process group, `pid_alive P` a single process.
 */
const LIVENESS = `group_alive() {
  g=$1
  if [ ! -r /proc/self/stat ]; then
    ps -axo pgid=,stat= | awk -v g="$g" '$1 == g && $2 !~ /^Z/ { alive=1 } END { exit !alive }'
    return
  fi
  for s in /proc/[0-9]*/stat; do
    { read -r line < "$s"; } 2>/dev/null || continue
    set -- \${line##*) }
    [ "$3" = "$g" ] || continue
    [ "$1" = Z ] || return 0
  done
  return 1
}
pid_alive() {
  if [ ! -r /proc/self/stat ]; then ps -p "$1" -o stat= | grep -q '^[^Z ]'; return; fi
  { read -r line < "/proc/$1/stat"; } 2>/dev/null || return 1
  set -- \${line##*) }
  [ "$1" != Z ]
}`;

/**
 * Runs detached from the launching call. Args: job dir, timeout seconds, cwd.
 *
 * The job is its process group: when the command exits, anything it left running is
 * stopped too, so nothing outlives the job or its deadline.
 */
const RUNNER = `J="$1"; T="$2"; C="$3"
${LIVENESS}
${OOM_COUNT_SHELL}
echo $$ > "$J/runner.pid"
exec > "$J/output.log" 2>&1 < /dev/null
# On gitterm.dev, Gitterm's own sandboxes have ~/.gitterm/callback.env, so a finished job is
# reported at once instead of polled. No other sandbox has the file, so nothing is sent.
report() {
  F="$J/../../callback.env"
  [ -r "$F" ] || return 0
  ( . "$F"
    S=failed; [ "$1" = 0 ] && S=succeeded
    [ -e "$J/timed_out" ] && S=timed_out; [ -e "$J/cancelled" ] && S=cancelled
    OOM=""; [ -e "$J/oom" ] && OOM=',"oomKilled":true'
    B="{\\"sandboxId\\":\\"$GITTERM_CALLBACK_SANDBOX\\",\\"jobId\\":\\"$(basename "$J")\\",\\"status\\":\\"$S\\",\\"exitCode\\":$1$OOM}"
    for i in 1 2 3; do
      if command -v curl >/dev/null 2>&1; then
        curl -fsS -m 10 -H "authorization: Bearer $GITTERM_CALLBACK_TOKEN" -H "content-type: application/json" -d "$B" "$GITTERM_CALLBACK_URL" >/dev/null 2>&1 && break
      elif command -v wget >/dev/null 2>&1; then
        wget -q -T 10 -O /dev/null --header="authorization: Bearer $GITTERM_CALLBACK_TOKEN" --header="content-type: application/json" --post-data="$B" "$GITTERM_CALLBACK_URL" && break
      else break; fi
      sleep "$i"
    done ) > /dev/null 2>&1 || true
}
finish() { ${NOW} > "$J/finished"; echo "$1" > "$J/exit.tmp"; mv "$J/exit.tmp" "$J/exit"; report "$1"; exit "$1"; }
cd "$C" 2>/dev/null || { echo "gitterm: working directory not found: $C"; finish 127; }
OOM0=$(oom_count)
if [ -s "$J/secret-names" ]; then
  setsid -w sh -c 'echo $$ > "$0/pgid"; . "$0/env.sh"; { sh "$0/command.sh"; echo $? > "$0/command-exit"; } 2>&1 | awk -v names="$0/secret-names" -f "$0/redact.awk"; [ -e "$0/command-exit" ] && exit "$(cat "$0/command-exit")"; exit 143' "$J" &
else
  setsid -w sh -c 'echo $$ > "$0/pgid"; . "$0/env.sh"; exec sh "$0/command.sh"' "$J" &
fi
child=$!
setsid sh -c 'sleep "$1"; [ -e "$0/exit" ] && exit 0; : > "$0/timed_out"; P=$(cat "$0/pgid"); kill -TERM -"$P" 2>/dev/null; sleep 10; kill -KILL -"$P" 2>/dev/null' "$J" "$T" > /dev/null 2>&1 &
dog=$!
wait "$child"; code=$?
OOM1=$(oom_count)
if [ ! -e "$J/timed_out" ] && [ ! -e "$J/cancelled" ] && ${oomDetectedShell("code", "OOM0", "OOM1", '"$J/output.log"')}; then
  : > "$J/oom"
fi
P=$(cat "$J/pgid" 2>/dev/null || true)
if [ -n "$P" ] && group_alive "$P"; then
  kill -TERM -"$P" 2>/dev/null
  i=0; while [ $i -lt 50 ] && group_alive "$P"; do sleep 0.1; i=$((i+1)); done
  kill -KILL -"$P" 2>/dev/null
fi
# Reaped here, quietly: a bash sh (macOS) would print "Terminated" into the job's log.
{ kill -TERM -"$dog" || kill "$dog"; wait "$dog"; } 2>/dev/null
finish "$code"
`;

const REDACT_AWK = `BEGIN {
  while ((getline name < names) > 0) if (name in ENVIRON) {
    k = split(ENVIRON[name], part, "\\n")
    for (j = 1; j <= k; j++) {
      sub(/\\r$/, "", part[j])
      if (length(part[j]) < 4) continue
      i = ++n
      while (i > 1 && length(secret[i - 1]) < length(part[j])) {
        secret[i] = secret[i - 1]
        i--
      }
      secret[i] = part[j]
    }
  }
}
{
  line = $0
  for (i = 1; i <= n; i++) {
    out = ""
    while ((at = index(line, secret[i])) > 0) { out = out substr(line, 1, at - 1) "[redacted]"; line = substr(line, at + length(secret[i])) }
    line = out line
  }
  print line
  fflush()
}
`;

export function redactablePieces(env: Record<string, string> = {}): string[] {
  return Object.values(env)
    .flatMap((value) => value.split(/\r?\n/))
    .filter((piece) => piece.length >= 4);
}

function envScript(env: Record<string, string> = {}): string {
  return Object.entries(env)
    .map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid variable name: ${key}`);
      return `export ${key}=${q(value)}`;
    })
    .join("\n");
}

export type JobReadOptions = {
  offset?: number;
  limit?: number;
  tailBytes?: number;
  waitMs?: number;
};

export type JobReadResult = {
  state: JobState;
  log: { bytes: Buffer; offset: number; totalBytes: number };
};

const MAX_LOG_READ_BYTES = 1024 * 1024;
const INLINE_COMMAND_LIMIT = 64 * 1024;
/** Cap one sandbox-side wait well below provider and API call timeouts. */
export const MAX_SANDBOX_WAIT_MS = 10_000;

function heredoc(target: string, content: string): string {
  const tag = `__GITTERM_${randomBytes(6).toString("hex")}__`;
  const body = content.endsWith("\n") ? content : `${content}\n`;
  return `cat <<'${tag}' > ${target}\n${body}${tag}`;
}

export type PreparedJobStart = {
  dir: string;
  blaxel: boolean;
  seconds: number;
  stagedFiles: string[];
  launchShell: string;
  readyShell: string;
};

/**
 * Uploads any secret env (and oversized command) as files, and returns the shell script
 * that prepares the job dir, moves secrets to 0600, and launches the runner.
 */
export async function prepareJobStart(
  backend: SandboxBackend,
  sandboxId: string,
  id: string,
  input: JobStartInput,
  readAfter?: JobReadOptions,
): Promise<PreparedJobStart> {
  const dir = jobDir(backend, id);
  const seconds = Math.max(1, Math.ceil(input.timeoutMs / 1000));
  const names = Object.keys(input.env ?? {});
  const envText = envScript(input.env);
  const inlineCommand = Buffer.byteLength(input.command) <= INLINE_COMMAND_LIMIT;
  const stagedFiles: string[] = [];
  const uploads: Array<Promise<void>> = [];
  let envFile: string | undefined;
  let commandFile: string | undefined;

  // Values are written to a file and moved to 0600 inside the sandbox, never on a command line.
  if (names.length) {
    envFile = `${backend.home}/.gitterm-env-${id}`;
    stagedFiles.push(envFile);
    uploads.push(backend.writeFile(sandboxId, envFile, Buffer.from(envText)));
  }
  if (!inlineCommand) {
    commandFile = `${backend.home}/.gitterm-cmd-${id}`;
    stagedFiles.push(commandFile);
    uploads.push(backend.writeFile(sandboxId, commandFile, Buffer.from(input.command)));
  }
  if (uploads.length) await Promise.all(uploads);

  const blaxel = backend.identity.provider === "blaxel";
  const runner = `sh runner.sh ${q(dir)} ${seconds} ${q(input.cwd)}`;
  const readyShell =
    'i=0; until [ -s runner.pid ]; do i=$((i+1)); [ $i -le 100 ] || { echo "the job runner did not start" >&2; exit 1; }; if [ $i -le 10 ]; then sleep 0.02; else sleep 0.1; fi; done';
  const lines = [
    "set -e",
    `J=${q(dir)}`,
    'mkdir -p "$J" && chmod 700 "$J"',
    '[ ! -e "$J/started" ] || { echo "job already started" >&2; exit 17; }',
    envFile
      ? `mv ${q(envFile)} "$J/env.sh" && chmod 600 "$J/env.sh"`
      : '(umask 077; : > "$J/env.sh")',
    commandFile
      ? `mv ${q(commandFile)} "$J/command.sh"`
      : heredoc('"$J/command.sh"', input.command),
    heredoc('"$J/runner.sh"', RUNNER),
    ...(names.length
      ? [
          heredoc('"$J/secret-names"', `${names.join("\n")}\n`),
          heredoc('"$J/redact.awk"', REDACT_AWK),
        ]
      : []),
    'cd "$J"',
    `${NOW} > started`,
    ...(blaxel
      ? [`exec ${runner}`]
      : [
          `nohup setsid ${runner} > /dev/null 2>&1 < /dev/null &`,
          readyShell,
          ...(readAfter ? [jobReadShell(dir, readAfter)] : ["echo started"]),
        ]),
  ];
  return { dir, blaxel, seconds, stagedFiles, launchShell: lines.join("\n"), readyShell };
}

export async function cleanupStagedJobFiles(
  backend: SandboxBackend,
  sandboxId: string,
  files: string[],
): Promise<void> {
  if (!files.length) return;
  await backend
    .run(sandboxId, `rm -f ${files.map(q).join(" ")}`, { timeoutMs: 15_000 })
    .catch(() => {});
}

export async function startJob(
  backend: SandboxBackend,
  sandboxId: string,
  id: string,
  input: JobStartInput,
  readAfter?: JobReadOptions,
): Promise<JobReadResult | null> {
  const prepared = await prepareJobStart(backend, sandboxId, id, input, readAfter);
  try {
    const launched = await backend.run(
      sandboxId,
      prepared.launchShell,
      prepared.blaxel ? { jobTimeoutSeconds: prepared.seconds + 30 } : { timeoutMs: 45_000 },
    );
    if (launched.exitCode !== 0)
      throw new Error(`Could not start the job in the sandbox (exit ${launched.exitCode})`);
    if (prepared.blaxel) {
      const ready = await backend.run(sandboxId, prepared.readyShell, {
        cwd: prepared.dir,
        timeoutMs: 30_000,
      });
      if (ready.exitCode !== 0) throw new Error("The job runner did not start");
      return null;
    }
    return readAfter ? parseJobRead(id, launched.stdout) : null;
  } catch (error) {
    await cleanupStagedJobFiles(backend, sandboxId, prepared.stagedFiles);
    throw error;
  }
}

function parseJobStateValues(
  id: string,
  stdout: string,
): {
  values: Record<string, string>;
  state: JobState | null;
} {
  const values = Object.fromEntries(
    stdout
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1).trim()]),
  );
  if (values.missing) return { values, state: null };
  const exitCode = values.exit ? Number(values.exit) : null;
  const status: JobStatus =
    exitCode !== null
      ? values.cancelled
        ? "cancelled"
        : values.timed_out
          ? "timed_out"
          : exitCode === 0
            ? "succeeded"
            : "failed"
      : values.runner_alive
        ? "running"
        : // The runner is gone without recording an exit, e.g. the sandbox restarted.
          "lost";
  const oomKilled = status === "failed" && (Boolean(values.oom) || exitCode === 137);
  return {
    values,
    state: {
      id,
      status,
      exitCode,
      ...(oomKilled ? { oomKilled: true } : {}),
      startedAt: values.started || null,
      finishedAt: values.finished || null,
      processAlive: Boolean(values.group_alive),
      logBytes: Number(values.log_bytes) || 0,
    },
  };
}

export function jobReadShell(dir: string, options: JobReadOptions = {}): string {
  const limit = Math.min(options.limit ?? options.tailBytes ?? 8 * 1024, MAX_LOG_READ_BYTES);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LOG_READ_BYTES)
    throw new Error("Log reads are limited to 1 MiB");
  if (options.offset !== undefined && (!Number.isSafeInteger(options.offset) || options.offset < 0))
    throw new Error("Invalid log offset");
  const waitMs = Math.min(Math.max(0, Math.round(options.waitMs ?? 0)), MAX_SANDBOX_WAIT_MS);
  const fastTicks = Math.min(10, Math.ceil(waitMs / 50));
  const slowTicks = waitMs > 500 ? Math.ceil((waitMs - 500) / 100) : 0;
  const maxTicks = fastTicks + slowTicks;
  const waitLines =
    maxTicks > 0
      ? [
          `_t=0`,
          `while [ "$_t" -lt ${maxTicks} ]; do`,
          `  [ -e "$J/exit" ] && break`,
          ...(options.offset !== undefined
            ? [
                `  _lb=$(wc -c < "$J/output.log" 2>/dev/null || echo 0)`,
                // Steady output then comes in batches, not in a call for every line.
                `  [ "$((_lb + 0))" -gt ${options.offset} ] && { ${options.offset ? '[ -e "$J/exit" ] || sleep 0.25; ' : ""}break; }`,
              ]
            : []),
          `  if [ "$((_t % 10))" -eq 0 ]; then _r=$(cat "$J/runner.pid" 2>/dev/null || true); [ -n "$_r" ] && ! pid_alive "$_r" && break; fi`,
          `  if [ "$_t" -lt ${fastTicks} ]; then sleep 0.05; else sleep 0.1; fi`,
          `  _t=$((_t + 1))`,
          `done`,
        ]
      : [];
  const offsetLine =
    options.offset !== undefined
      ? `OFF=${options.offset}`
      : `if [ "$LOG_BYTES" -gt ${limit} ]; then OFF=$((LOG_BYTES - ${limit})); else OFF=0; fi`;
  return [
    LIVENESS,
    `J=${q(dir)}`,
    `[ -e "$J/started" ] || { echo missing=1; exit 0; }`,
    ...waitLines,
    // Check runner liveness before exit, then exit before log size so a finished job never misses trailing bytes.
    `R=$(cat "$J/runner.pid" 2>/dev/null || true)`,
    `[ -z "$R" ] || ! pid_alive "$R" || echo runner_alive=1`,
    `echo "started=$(cat "$J/started")"`,
    `echo "finished=$(cat "$J/finished" 2>/dev/null)"`,
    `echo "exit=$(cat "$J/exit" 2>/dev/null)"`,
    `[ ! -e "$J/cancelled" ] || echo cancelled=1`,
    `[ ! -e "$J/timed_out" ] || echo timed_out=1`,
    `[ ! -e "$J/oom" ] || echo oom=1`,
    `P=$(cat "$J/pgid" 2>/dev/null || true)`,
    `[ -z "$P" ] || ! group_alive "$P" || echo group_alive=1`,
    `LOG_BYTES=$(wc -c < "$J/output.log" 2>/dev/null || echo 0)`,
    `LOG_BYTES=$((LOG_BYTES + 0))`,
    offsetLine,
    `echo "offset=$OFF"`,
    `echo "log_bytes=$LOG_BYTES"`,
    `if [ "$LOG_BYTES" -gt "$OFF" ]; then printf 'log_gz='; tail -c "+$((OFF + 1))" "$J/output.log" 2>/dev/null | head -c ${limit} | gzip -c | base64 | tr -d '\\n'; echo; fi`,
  ].join("\n");
}

export function parseJobRead(id: string, stdout: string): JobReadResult | null {
  const { values, state } = parseJobStateValues(id, stdout);
  if (!state) return null;
  const offset = Number(values.offset) || 0;
  const bytes = values.log_gz ? gunzipSync(Buffer.from(values.log_gz, "base64")) : Buffer.alloc(0);
  const totalBytes = Math.max(state.logBytes, offset + bytes.byteLength);
  state.logBytes = totalBytes;
  return { state, log: { bytes, offset, totalBytes } };
}

/** Reads job state and a slice of its output log in one round trip. */
export async function readJob(
  backend: SandboxBackend,
  sandboxId: string,
  id: string,
  options: JobReadOptions = {},
): Promise<JobReadResult | null> {
  const dir = jobDir(backend, id);
  const waitMs = Math.min(Math.max(0, Math.round(options.waitMs ?? 0)), MAX_SANDBOX_WAIT_MS);
  const result = await backend.run(sandboxId, jobReadShell(dir, options), {
    timeoutMs: Math.max(30_000, waitMs + 20_000),
  });
  if (result.exitCode !== 0) throw new Error("Could not read job state from the sandbox");
  return parseJobRead(id, result.stdout);
}

export async function readJobState(
  backend: SandboxBackend,
  sandboxId: string,
  id: string,
): Promise<JobState | null> {
  const dir = jobDir(backend, id);
  const result = await backend.run(
    sandboxId,
    [
      LIVENESS,
      `J=${q(dir)}`,
      `[ -e "$J/started" ] || { echo missing=1; exit 0; }`,
      // The runner writes the exit file before it exits, so check it is alive first: a job
      // finishing between the two reads is then never taken for lost.
      `R=$(cat "$J/runner.pid" 2>/dev/null || true)`,
      `[ -z "$R" ] || ! pid_alive "$R" || echo runner_alive=1`,
      `echo "started=$(cat "$J/started")"`,
      `echo "finished=$(cat "$J/finished" 2>/dev/null)"`,
      `echo "exit=$(cat "$J/exit" 2>/dev/null)"`,
      `[ ! -e "$J/cancelled" ] || echo cancelled=1`,
      `[ ! -e "$J/timed_out" ] || echo timed_out=1`,
      `[ ! -e "$J/oom" ] || echo oom=1`,
      `P=$(cat "$J/pgid" 2>/dev/null || true)`,
      `[ -z "$P" ] || ! group_alive "$P" || echo group_alive=1`,
      `echo "log_bytes=$(wc -c < "$J/output.log" 2>/dev/null || echo 0)"`,
    ].join("\n"),
    { timeoutMs: 30_000 },
  );
  if (result.exitCode !== 0) throw new Error("Could not read job state from the sandbox");
  return parseJobStateValues(id, result.stdout).state;
}

/** Signals the job's process group: TERM, then KILL after `graceSeconds`. */
export async function cancelJob(
  backend: SandboxBackend,
  sandboxId: string,
  id: string,
  graceSeconds = 5,
): Promise<void> {
  const dir = jobDir(backend, id);
  const result = await backend.run(
    sandboxId,
    [
      LIVENESS,
      `J=${q(dir)}`,
      `[ -e "$J/started" ] || { echo "unknown job" >&2; exit 3; }`,
      `P=$(cat "$J/pgid" 2>/dev/null || true)`,
      // A finished job is only left alone once its whole process group is gone.
      `if [ -e "$J/exit" ]; then [ -n "$P" ] && group_alive "$P" || exit 0; else : > "$J/cancelled"; fi`,
      `[ -n "$P" ] || exit 0`,
      `kill -TERM -"$P" 2>/dev/null || true`,
      `i=0; while [ $i -lt ${graceSeconds * 10} ] && group_alive "$P"; do sleep 0.1; i=$((i+1)); done`,
      `kill -KILL -"$P" 2>/dev/null || true`,
      `i=0; while [ $i -lt 50 ] && [ ! -e "$J/exit" ]; do sleep 0.1; i=$((i+1)); done`,
    ].join("\n"),
    { timeoutMs: (graceSeconds + 15) * 1000 },
  );
  if (result.exitCode === 3) throw new Error(`Unknown job ${id}`);
  if (result.exitCode !== 0) throw new Error("Could not cancel the job");
}
