/**
 * Out-of-memory detection shared by sandbox jobs (`@gitterm/sdk`, POSIX `sh`) and the agent
 * supervisor (`startAgentCommand`, `bash`). Everything here is POSIX `sh`.
 */

/**
 * Defines `oom_count`, which prints the kernel's oom_kill count for this process's memory cgroup
 * (v2, then v1). Only a root-cgroup Linux VM falls back to the machine-wide `/proc/vmstat`.
 */
export const OOM_COUNT_SHELL = [
  "oom_count() {",
  "_cg=$(sed -n 's/^0:://p' /proc/self/cgroup 2>/dev/null | head -n 1);",
  '_f="/sys/fs/cgroup${_cg%/}/memory.events";',
  '[ -n "$_cg" ] && [ -r "$_f" ] || _f=/sys/fs/cgroup/memory.events;',
  '[ -r "$_f" ] || _f=/sys/fs/cgroup/memory/memory.oom_control;',
  '[ -r "$_f" ] || { [ "$_cg" = / ] && _f=/proc/vmstat; };',
  '[ -r "$_f" ] || { echo 0; return; };',
  `awk '$1 == "oom_kill" { n = $2 } END { print n + 0 }' "$_f" 2>/dev/null || echo 0;`,
  "}",
].join(" ");

/** Log lines that prove the process itself ran out of memory. */
export const OOM_LOG_EXPLICIT_PATTERN =
  "JavaScript heap out of memory|FATAL ERROR:.*Allocation failed|Cannot allocate memory";

/** Log lines that point at a kill, trusted only alongside a rising oom_kill count. */
export const OOM_LOG_KILL_PATTERN =
  "Killed|SIGKILL|signal: killed|exit status 137|out of memory|Cannot allocate memory|ENOMEM";

/**
 * A shell condition that is true when a non-zero exit was an out-of-memory kill: exit 137, an
 * explicit allocation failure in the log tail, or a rising oom_kill count with kill evidence in
 * the log tail. The count alone is not enough: a parallel job's OOM raises it for everyone.
 *
 * `code`, `before` and `after` are shell variable names; `log` is a shell word for the log path.
 */
export function oomDetectedShell(code: string, before: string, after: string, log: string) {
  const tail = `tail -c 4096 ${log} 2>/dev/null`;
  return `[ "$${code}" != 0 ] && { [ "$${code}" = 137 ] || ${tail} | grep -qiE '${OOM_LOG_EXPLICIT_PATTERN}' || { [ "$${after}" -gt "$${before}" ] 2>/dev/null && ${tail} | grep -qiE '${OOM_LOG_KILL_PATTERN}'; }; }`;
}
