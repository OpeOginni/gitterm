import { shellQuote } from "@gitterm/agent-runtime/sandbox/types";
import type { WorkspaceRepoProvisioning } from "./compute";

/**
 * Shell that puts the repository into the current directory of a machine. On a fresh
 * machine that is a clone. A machine started from a project snapshot already holds a clone
 * from the workspace it was saved from: that one is brought to what a fresh clone would be,
 * keeping the files Git ignores (installed dependencies, build caches), which is what makes
 * starting from a snapshot worth it.
 *
 * Git credentials must be configured before it runs, as for a clone.
 */
export function repositoryCheckoutCommand(repo: WorkspaceRepoProvisioning, url: string): string {
  const ref = repo.checkoutRef || repo.branch || "";
  const clone = `GIT_TERMINAL_PROMPT=0 git clone${ref ? ` --branch ${shellQuote(ref)}` : ""} ${shellQuote(url)} .`;
  // A pinned commit is checked out last, fetched by its SHA when no branch brought it.
  const sha = repo.baseCommit ? shellQuote(repo.baseCommit) : "";
  const pin = sha
    ? `{ git cat-file -e ${sha}^{commit} 2>/dev/null || GIT_TERMINAL_PROMPT=0 git fetch -q origin ${sha}; }; git checkout -q -f --detach ${sha}`
    : "true";
  return [
    "set -e",
    // Not a checkout (a fresh machine, or a snapshot without one): clone as usual.
    `if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then ${clone}; ${pin}; exit 0; fi`,
    `git remote set-url origin ${shellQuote(url)}`,
    "export GIT_TERMINAL_PROMPT=0",
    `ref=${shellQuote(ref)}`,
    // The repository's default branch: asked for when it is the one wanted, else as last known.
    `if [ -n "$ref" ]; then base=$(git symbolic-ref -q --short refs/remotes/origin/HEAD || true); base=\${base#origin/}`,
    `else base=$(git ls-remote --symref origin HEAD 2>/dev/null | awk '$1 == "ref:" { sub("^refs/heads/", "", $2); print $2 }'); ref=$base; fi`,
    // Only the branch, and the default one its changes are compared with. Not every branch of
    // the repository, and not --depth, which would cut the clone's history.
    `if [ -n "$ref" ] && git fetch -q origin "+refs/heads/$ref:refs/remotes/origin/$ref" \${base:+"+refs/heads/$base:refs/remotes/origin/$base"} 2>/dev/null; then`,
    `  [ -z "$base" ] || git symbolic-ref refs/remotes/origin/HEAD "refs/remotes/origin/$base"`,
    // A tag, a commit, or a branch that is gone: everything, as a clone has.
    "else",
    "  git fetch --prune origin",
    "  git remote set-head origin --auto >/dev/null 2>&1 || true",
    `  if [ -z "$ref" ]; then ref=$(git symbolic-ref --short refs/remotes/origin/HEAD); ref=\${ref#origin/}; fi`,
    "fi",
    // A branch follows origin; anything else (a tag, a commit) is checked out as it is.
    `git checkout -q -f -B "$ref" "origin/$ref" 2>/dev/null || git checkout -q -f --detach "$ref"`,
    pin,
    "git reset -q --hard",
    // Without -x: untracked leftovers go, ignored files stay.
    "git clean -q -fd",
    // The earlier workspace's handoff bookkeeping does not describe this one.
    `rm -f "$(git rev-parse --git-dir)/gitterm-handoff.json"`,
  ].join("\n");
}

/**
 * Shell run in a workspace just before its disk is saved as a project snapshot. The
 * workspace is deleted afterwards, so nothing in it has to keep working. It removes what
 * must not be kept: credentials GitTerm wrote and the default state (including logins and
 * conversations) of every agent in `SCRUBBED_AGENTS`. That is the agent's whole folder, not
 * just its login file: GitTerm writes its settings again in the next workspace. Any step that
 * fails fails the command, and the snapshot is not taken.
 */
export const SCRUB_WORKSPACE_COMMAND = [
  "rm -rf /tmp/gitterm-repository-auth /tmp/gitterm-git-askpass /tmp/agent-server.log",
  "{ rm -rf /run/gitterm 2>/dev/null || sudo -n rm -rf /run/gitterm; }",
  'rm -f "$HOME/.gitterm/opencode/credentials.json" "$HOME/.gitterm/github/config.json" "$HOME/.gitterm/callback.env"',
  'rm -rf "${XDG_STATE_HOME:-$HOME/.local/state}/opencode" "${OPENCODE_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/opencode}"',
  'rm -rf "$HOME/.claude" "$HOME/.claude.json" "${XDG_CONFIG_HOME:-$HOME/.config}/claude-code"',
  // T3 Code: its threads, pairings and provider secrets, and the Codex it runs.
  'rm -rf "${T3CODE_HOME:-$HOME/.t3}" "${XDG_CACHE_HOME:-$HOME/.cache}/t3code" "${CODEX_HOME:-$HOME/.codex}"',
  // Pi, and the files sent to it through the browser terminal.
  'rm -rf "$HOME/.pi" ${PI_CODING_AGENT_DIR:+"$PI_CODING_AGENT_DIR"} ${PI_CODING_AGENT_SESSION_DIR:+"$PI_CODING_AGENT_SESSION_DIR"} "$HOME/.gitterm/uploads"',
  // Exit 5: there was no helper to remove.
  "{ git config --global --unset-all credential.helper || [ $? -eq 5 ]; }",
  "sync",
].join(" && ");

/** The agents (by provisioner key) whose credentials and conversations the scrub removes. */
export const SCRUBBED_AGENTS: ReadonlySet<string> = new Set(["opencode", "t3code", "pi"]);

const AGENT_PROCESSES = [
  // Don't match the shell whose command line contains the pattern.
  "-f '[o]pencode serve'",
  "-f '[t]3 start'",
  "-x claude",
  "-x codex",
  "-x ttyd",
  "-x pi",
];
const signalAgents = (signal: string) =>
  AGENT_PROCESSES.map((match) => `pkill -${signal} ${match} 2>/dev/null || true`);

export const PREPARE_PROJECT_SNAPSHOT_COMMAND = [
  ...signalAgents("TERM"),
  // Pi runs in the terminal's tmux, which outlives ttyd.
  "tmux kill-server 2>/dev/null || true",
  "sleep 1",
  // One still shutting down could write its state back after the scrub.
  ...signalAgents("KILL"),
  SCRUB_WORKSPACE_COMMAND,
].join("; ");
