/**
 * How a workspace installs its agent on a plain image: the default for every provider. An
 * admin can instead start an image from a prebuilt snapshot or template that has the agent
 * (image metadata `snapshot`, or E2B `templateId`), which skips these commands.
 *
 * Everything goes to `~/.local`, so it works without root. The workspace runs the agent and
 * its commands with `~/.local/bin` first on PATH.
 */

const NODE_VERSION = "24.11.1";
export const CLAUDE_CODE_VERSION = "2.1.358";
export const CODEX_VERSION = "0.180.0";
export const CLAUDE_CODE_PACKAGE = `@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}`;
export const CODEX_PACKAGE = `@openai/codex@${CODEX_VERSION}`;

/**
 * Makes Node 22.19 or newer available: the image's own if it has one, otherwise Node
 * 24 from nodejs.org in `~/.local`.
 */
export const ENSURE_NODE_COMMAND = [
  'export PATH="$HOME/.local/bin:$PATH"',
  "if ! node -e 'const [a, b] = process.versions.node.split(\".\").map(Number); process.exit(a > 22 || (a === 22 && b >= 19) ? 0 : 1)' 2>/dev/null; then",
  '  case "$(uname -m)" in x86_64) arch=x64 ;; aarch64|arm64) arch=arm64 ;; *) echo "No Node build for $(uname -m)." >&2; exit 1 ;; esac',
  '  mkdir -p "$HOME/.local/node" "$HOME/.local/bin"',
  `  curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-$(uname -s | tr "[:upper:]" "[:lower:]")-$arch.tar.gz" | tar -xz -C "$HOME/.local/node" --strip-components=1`,
  '  for bin in node npm npx; do ln -sf "$HOME/.local/node/bin/$bin" "$HOME/.local/bin/$bin"; done',
  "fi",
].join("\n");

export const NPM_INSTALL_GLOBAL =
  'npm install -g --prefix "$HOME/.local" --prefer-offline --loglevel=error --no-audit --fund=false --no-update-notifier';

const OPENCODE_PACKAGE = "@opencode/cli@2";

/**
 * Whether the machine already has OpenCode 2.4.5 or a later 2.x release (some base images do), in
 * the login shell and PATH the workspace starts its agent with. The CLI prints `opencode v2.6.7`;
 * for an older one, a prerelease or anything else it is installed.
 */
const HAS_OPENCODE = `bash -lc 'export PATH="$HOME/.local/bin:$PATH"; opencode --version' 2>/dev/null </dev/null | grep -Eq '^(opencode )?v?2\\.(4\\.([5-9]|[1-9][0-9]+)|([5-9]|[1-9][0-9]+)\\.[0-9]+)$'`;

/**
 * Installs npm packages (and Node, when needed) into `~/.local`. OpenCode 2 is left out where
 * the machine has it.
 */
export function npmInstallCommand(packages: string[]): string {
  const install = `${NPM_INSTALL_GLOBAL} ${packages.join(" ")}`;
  const others = packages.filter((name) => name !== OPENCODE_PACKAGE);
  return [
    "set -e",
    ENSURE_NODE_COMMAND,
    'if [ "$(npm --version | cut -d. -f1)" -ge 12 ]; then export npm_config_allow_scripts="@opencode/cli,@anthropic-ai/claude-code"; fi',
    ...(others.length === packages.length
      ? [install]
      : [
          `if ${HAS_OPENCODE}; then`,
          `  ${others.length ? `${NPM_INSTALL_GLOBAL} ${others.join(" ")}` : ":"}`,
          "else",
          `  ${install}`,
          "fi",
        ]),
  ].join("\n");
}

/**
 * Runs commands at the same time, each in its own shell, and fails when any of them does. It
 * waits for all of them either way, so nothing is left running. They must not share a lock:
 * two that use apt can't run together.
 *
 * Each one's output is held until all have finished, then printed whole. What a failed command
 * said comes last and is all there is on stderr, so the reason isn't lost among the others' lines.
 */
export function runTogether(...commands: string[]): string {
  return [
    "(",
    "logs=$(mktemp -d) || exit 1",
    `trap 'rm -rf "$logs"' EXIT`,
    'pids=""',
    ...commands.map(
      (command, index) => `( set -e\n${command}\n) >"$logs/${index}" 2>&1 & pids="$pids $!"`,
    ),
    'index=0; failed=""',
    "for pid in $pids; do",
    '  if wait "$pid"; then cat "$logs/$index"; else failed="$failed $index"; fi',
    "  index=$((index + 1))",
    "done",
    'for index in $failed; do cat "$logs/$index" >&2; done',
    '[ -z "$failed" ]',
    ")",
  ].join("\n");
}
