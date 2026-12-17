import { randomBytes } from "node:crypto";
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
    read -r line < "$s" 2>/dev/null || continue
    set -- \${line##*) }
    [ "$3" = "$g" ] || continue
    [ "$1" = Z ] || return 0
  done
  return 1
}
pid_alive() {
  if [ ! -r /proc/self/stat ]; then ps -p "$1" -o stat= | grep -q '^[^Z ]'; return; fi
  read -r line < "/proc/$1/stat" 2>/dev/null || return 1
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
oom_count() {
  CG=$(sed -n 's/^0:://p' /proc/self/cgroup 2>/dev/null | head -n 1)
  if [ -n "$CG" ] && [ -r "/sys/fs/cgroup\${CG%/}/memory.events" ]; then
    awk '$1 == "oom_kill" { print $2; found=1 } END { if (!found) print 0 }' "/sys/fs/cgroup\${CG%/}/memory.events" 2>/dev/null || echo 0
  elif [ -r /sys/fs/cgroup/memory.events ]; then
    awk '$1 == "oom_kill" { print $2; found=1 } END { if (!found) print 0 }' /sys/fs/cgroup/memory.events 2>/dev/null || echo 0
  elif [ -r /sys/fs/cgroup/memory/memory.oom_control ]; then
    awk '$1 == "oom_kill" { print $2; found=1 } END { if (!found) print 0 }' /sys/fs/cgroup/memory/memory.oom_control 2>/dev/null || echo 0
  elif [ "$CG" = "/" ] && [ -r /proc/vmstat ]; then
    awk '$1 == "oom_kill" { print $2; found=1 } END { if (!found) print 0 }' /proc/vmstat 2>/dev/null || echo 0
  else
    echo 0
  fi
}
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
if [ "$code" != 0 ] && [ ! -e "$J/timed_out" ] && [ ! -e "$J/cancelled" ] && { [ "$OOM1" -gt "$OOM0" ] 2>/dev/null || [ "$code" = 137 ] || tail -c 4096 "$J/output.log" 2>/dev/null | grep -qiE 'JavaScript heap out of memory|FATAL ERROR:.*Allocation failed'; }; then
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

export async function startJob(
  backend: SandboxBackend,
  sandboxId: string,
  id: string,
  input: JobStartInput,
): Promise<void> {
  const dir = jobDir(backend, id);
  const seconds = Math.max(1, Math.ceil(input.timeoutMs / 1000));
  const prepared = await backend.run(
    sandboxId,
    `mkdir -p ${q(dir)} && chmod 700 ${q(dir)} && [ ! -e ${q(`${dir}/started`)} ]`,
    { timeoutMs: 30_000 },
  );
  if (prepared.exitCode !== 0) throw new Error(`Could not prepare job ${id} in the sandbox`);
  // Values are written to a 0600 file inside the sandbox, not passed on a command line.
  // The files are independent, so they upload in parallel; on exe.dev each write takes ~2 s.
  const names = Object.keys(input.env ?? {});
  const files: Record<string, string> = {
    "env.sh": envScript(input.env),
    "command.sh": input.command,
    "runner.sh": RUNNER,
  };
  if (names.length) {
    files["secret-names"] = `${names.join("\n")}\n`;
    files["redact.awk"] = REDACT_AWK;
  }
  await Promise.all(
    Object.entries(files).map(([name, text]) =>
      backend.writeFile(sandboxId, `${dir}/${name}`, Buffer.from(text)),
    ),
  );
  // Blaxel must own the runner process to keep the VM awake for the job.
  const blaxel = backend.identity.provider === "blaxel";
  const runner = `sh runner.sh ${q(dir)} ${seconds} ${q(input.cwd)}`;
  const ready = `i=0; until [ -s runner.pid ]; do i=$((i+1)); [ $i -le 100 ] || { echo "the job runner did not start" >&2; exit 1; }; sleep 0.1; done`;
  const launched = await backend.run(
    sandboxId,
    [
      `set -e`,
      `cd ${q(dir)}`,
      `chmod 600 env.sh`,
      `[ ! -e started ] || { echo "job already started" >&2; exit 17; }`,
      `${NOW} > started`,
      blaxel
        ? `exec ${runner}`
        : `nohup setsid ${runner} > /dev/null 2>&1 < /dev/null &\n${ready}\necho started`,
    ].join("\n"),
    blaxel ? { jobTimeoutSeconds: seconds + 30 } : { timeoutMs: 30_000 },
  );
  if (launched.exitCode !== 0)
    throw new Error(`Could not start the job in the sandbox (exit ${launched.exitCode})`);
  if (
    blaxel &&
    (await backend.run(sandboxId, ready, { cwd: dir, timeoutMs: 30_000 })).exitCode !== 0
  )
    throw new Error("The job runner did not start");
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
  const values = Object.fromEntries(
    result.stdout
      .split("\n")
      .filter((line) => line.includes("="))
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1).trim()]),
  );
  if (values.missing) return null;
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
    id,
    status,
    exitCode,
    ...(oomKilled ? { oomKilled: true } : {}),
    startedAt: values.started || null,
    finishedAt: values.finished || null,
    processAlive: Boolean(values.group_alive),
    logBytes: Number(values.log_bytes) || 0,
  };
}

/** Reads `limit` bytes of combined stdout/stderr starting at `offset`. */
export async function readJobLog(
  backend: SandboxBackend,
  sandboxId: string,
  id: string,
  offset: number,
  limit: number,
): Promise<Buffer> {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid log offset");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1024 * 1024)
    throw new Error("Log reads are limited to 1 MiB");
  const result = await backend.run(
    sandboxId,
    `tail -c +${offset + 1} ${q(`${jobDir(backend, id)}/output.log`)} 2>/dev/null | head -c ${limit} | base64 | tr -d '\\n'`,
    { timeoutMs: 30_000 },
  );
  if (result.exitCode !== 0) throw new Error("Could not read the job log");
  return Buffer.from(result.stdout.trim(), "base64");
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
