import { createHash } from "node:crypto";
import path from "node:path";

const q = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

/** Installs a tool only when the sandbox's image doesn't have it. */
const ensure = (tool: string, install: string) =>
  `{ command -v ${tool} >/dev/null 2>&1 || ${install}; }`;

/** How each lockfile's dependencies are installed; the first one found in a directory counts. */
const JAVASCRIPT: readonly [file: string, install: string][] = [
  [
    "bun.lock",
    `${ensure("bun", "curl -fsSL https://bun.sh/install | bash")} && { bun install --frozen-lockfile || bun install; }`,
  ],
  ["bun.lockb", `${ensure("bun", "curl -fsSL https://bun.sh/install | bash")} && bun install`],
  [
    "pnpm-lock.yaml",
    `${ensure("pnpm", "curl -fsSL https://get.pnpm.io/install.sh | SHELL=/bin/bash bash -")} && { pnpm install --frozen-lockfile || pnpm install; }`,
  ],
  [
    "yarn.lock",
    `${ensure("yarn", 'corepack enable --install-directory "$HOME/.local/bin"')} && yarn install`,
  ],
  ["package-lock.json", "{ npm ci --no-audit --no-fund --prefer-offline || npm install; }"],
  ["package.json", "npm install"],
];

const RUST = ensure(
  "cargo",
  "curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal -c clippy -c rustfmt --no-modify-path",
);

/** `directory` and every one above it, up to the checkout's root (""). */
function upwards(directory: string): string[] {
  const found = [directory];
  while (found.at(-1)) found.push(path.posix.dirname(found.at(-1)!).replace(/^\.$/, ""));
  return found;
}

/**
 * Wraps a command so that it finds its tools and dependencies in a sandbox, which starts with
 * neither: it first installs those of the nearest lockfile, once, and again when it changes.
 * `files` are the synced files with their hashes, `directory` is relative to the checkout.
 */
export function withSetup(
  command: string,
  files: readonly { path: string; sha256: string }[],
  directory: string,
): string {
  const hashes = new Map(files.map((file) => [file.path, file.sha256]));
  const steps: { directory: string; install: string; version: string }[] = [];
  const nearest = (name: string) =>
    upwards(directory).find((dir) => hashes.has(path.posix.join(dir, name)));
  const project = nearest("package.json");
  const locked = upwards(directory).find((dir) =>
    JAVASCRIPT.some(([file]) => file !== "package.json" && hashes.has(path.posix.join(dir, file))),
  );
  if (project !== undefined) {
    const dir = locked ?? project;
    const [file, install] = JAVASCRIPT.find(([name]) => hashes.has(path.posix.join(dir, name)))!;
    steps.push({ directory: dir, install, version: hashes.get(path.posix.join(dir, file))! });
  }
  if (nearest("Cargo.toml") !== undefined) steps.push({ directory, install: RUST, version: "" });

  const paths =
    'export PNPM_HOME="$HOME/.local/share/pnpm"; export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PNPM_HOME:$PNPM_HOME/bin:$HOME/.cargo/bin:$PATH"';
  const setup = steps.map(({ directory: dir, install, version }) => {
    const id = createHash("sha256").update(`${dir}\0${install}`).digest("hex").slice(0, 12);
    const marker = `"$HOME/.gitterm/setup-${id}"`;
    // Parallel runs wait for the one that installs.
    return [
      "(",
      `exec 9>${marker}.lock; ! command -v flock >/dev/null || flock 9`,
      `[ "$(cat ${marker} 2>/dev/null)" = ${q(version || "done")} ] && exit 0`,
      // A failed install can leave the dependencies half replaced, so the old version no longer counts.
      `rm -f ${marker} || exit 1`,
      `cd "$HOME/project"/${q(dir)} || exit 1`,
      `echo "gitterm: installing dependencies"`,
      // Not inherited, so a server an install leaves running can't hold the lock.
      `( ${install} ) > ${marker}.log 2>&1 9>&- || { code=$?; tail -n 60 ${marker}.log; echo "gitterm: installing dependencies failed. Run with --no-install to skip it."; exit $code; }`,
      `printf %s ${q(version || "done")} > ${marker}`,
      ") &",
      'installs="$installs $!"',
    ].join("\n");
  });
  // Tools and dependencies install side by side.
  const wait = "for install in $installs; do wait $install || exit $?; done";
  return [
    paths,
    'mkdir -p "$HOME/.gitterm"',
    "installs=",
    ...setup,
    ...(setup.length ? [wait] : []),
    command,
  ].join("\n");
}

/** One argument is a shell command as written; several are a program and its arguments. */
export const shellCommand = (words: readonly string[]) =>
  words.length === 1
    ? words[0]!
    : words.map((word) => (/^[\w./:=@%+,-]+$/.test(word) ? word : q(word))).join(" ");

/** Why `gitterm sandbox auto` sent a command, for the line that says so. */
export const SENT_BECAUSE = {
  disk: "this disk is nearly full",
  busy: "this computer is busy",
  faster: "it was faster there last time",
};

const RUN_VALUE_OPTIONS = [
  "--machine",
  "--timeout",
  "--dir",
  "--account",
  "--session",
  "--or-local",
];

/**
 * Splits `gitterm run`'s own options from the command it runs, which starts at `--` or at the
 * first word that isn't an option, so `gitterm run npm test --watch` keeps its `--watch`.
 */
export function splitRunArguments(argv: readonly string[]): { own: string[]; command: string[] } {
  const start =
    argv[0] === "run" ? 1 : /^(sandbox|sb)$/.test(argv[0] ?? "") && argv[1] === "run" ? 2 : 0;
  if (!start) return { own: [...argv], command: [] };
  let end = start;
  while (end < argv.length && argv[end]!.startsWith("-") && argv[end] !== "--")
    end += RUN_VALUE_OPTIONS.includes(argv[end]!) ? 2 : 1;
  return {
    own: argv.slice(0, end),
    command: argv.slice(argv[end] === "--" ? end + 1 : end),
  };
}
