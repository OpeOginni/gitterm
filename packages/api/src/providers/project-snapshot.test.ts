import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { WorkspaceRepoProvisioning } from "./compute";
import { SCRUB_WORKSPACE_COMMAND, repositoryCheckoutCommand } from "./project-snapshot";

const execute = promisify(execFile);
let root: string;
let origin: string;
let machine: string;
const git = (directory: string, ...args: string[]) =>
  execute("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd: directory,
  }).then((result) => result.stdout.trim());
const repo = (overrides: Partial<WorkspaceRepoProvisioning> = {}) =>
  ({ url: origin, name: "repo", ...overrides }) as WorkspaceRepoProvisioning;
/** Runs the checkout script in the machine's repository directory, as a provider does. */
const checkout = (overrides?: Partial<WorkspaceRepoProvisioning>) =>
  execute("bash", ["-c", repositoryCheckoutCommand(repo(overrides), origin)], { cwd: machine });

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "gitterm-project-snapshot-"));
  origin = path.join(root, "origin");
  machine = path.join(root, "machine");
  await mkdir(origin);
  await git(origin, "init", "-q", "-b", "main");
  await writeFile(path.join(origin, "app.txt"), "one\n");
  await writeFile(path.join(origin, ".gitignore"), "node_modules/\n");
  await git(origin, "add", ".");
  await git(origin, "commit", "-qm", "one");
  await mkdir(machine);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test("a fresh machine gets a clone", async () => {
  await checkout();
  expect(await readFile(path.join(machine, "app.txt"), "utf8")).toBe("one\n");
  expect(await git(machine, "symbolic-ref", "--short", "HEAD")).toBe("main");
});

test("a machine started from a snapshot is brought to a fresh clone's state, keeping ignored files", async () => {
  await checkout();
  // What an earlier workspace left behind: its own branch and commit, edits, untracked
  // files, installed dependencies and the handoff's bookkeeping.
  await git(machine, "checkout", "-q", "-b", "feature/old");
  await writeFile(path.join(machine, "app.txt"), "old work\n");
  await git(machine, "commit", "-qam", "old work");
  await writeFile(path.join(machine, "app.txt"), "uncommitted\n");
  await writeFile(path.join(machine, "scratch.txt"), "untracked\n");
  await mkdir(path.join(machine, "node_modules"));
  await writeFile(path.join(machine, "node_modules", "dep.js"), "installed\n");
  await writeFile(path.join(machine, ".git", "gitterm-handoff.json"), "{}");
  // Meanwhile origin moved on.
  await writeFile(path.join(origin, "app.txt"), "two\n");
  await git(origin, "commit", "-qam", "two");

  await checkout();
  expect(await git(machine, "symbolic-ref", "--short", "HEAD")).toBe("main");
  expect(await git(machine, "rev-parse", "HEAD")).toBe(await git(origin, "rev-parse", "HEAD"));
  expect(await git(machine, "status", "--porcelain")).toBe("");
  expect(await readFile(path.join(machine, "app.txt"), "utf8")).toBe("two\n");
  expect(await readdir(machine)).not.toContain("scratch.txt");
  expect(await readFile(path.join(machine, "node_modules", "dep.js"), "utf8")).toBe("installed\n");
  expect(await readdir(path.join(machine, ".git"))).not.toContain("gitterm-handoff.json");
});

test("a refresh brings only the branch and the default one, with their history", async () => {
  await git(origin, "branch", "release");
  await git(origin, "branch", "other");
  await checkout();
  const other = await git(origin, "rev-parse", "other");
  for (const branch of ["main", "release", "other"]) {
    await git(origin, "checkout", "-q", branch);
    await writeFile(path.join(origin, "app.txt"), `${branch}\n`);
    await git(origin, "commit", "-qam", branch);
  }

  await checkout({ branch: "release" });
  const heads = (ref: string) => git(machine, "rev-parse", ref);
  expect(await heads("HEAD")).toBe(await git(origin, "rev-parse", "release"));
  expect(await heads("origin/main")).toBe(await git(origin, "rev-parse", "main"));
  expect(await heads("origin/other")).toBe(other);
  expect(await git(machine, "rev-parse", "--is-shallow-repository")).toBe("false");
  expect(await git(machine, "rev-list", "--count", "HEAD")).toBe("2");

  // Without a branch, the default one as origin has it now.
  await git(origin, "symbolic-ref", "HEAD", "refs/heads/other");
  await checkout();
  expect(await git(machine, "symbolic-ref", "--short", "HEAD")).toBe("other");
  expect(await heads("HEAD")).toBe(await git(origin, "rev-parse", "other"));
  expect(await git(machine, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")).toBe(
    "origin/other",
  );
});

test("a requested branch or tag is checked out from the refreshed clone", async () => {
  await git(origin, "checkout", "-q", "-b", "release");
  await writeFile(path.join(origin, "app.txt"), "release\n");
  await git(origin, "commit", "-qam", "release");
  await git(origin, "tag", "v1");
  await git(origin, "checkout", "-q", "main");
  await checkout();

  await checkout({ branch: "release" });
  expect(await git(machine, "symbolic-ref", "--short", "HEAD")).toBe("release");
  expect(await readFile(path.join(machine, "app.txt"), "utf8")).toBe("release\n");

  await checkout({ checkoutRef: "v1" });
  expect(await git(machine, "rev-parse", "HEAD")).toBe(await git(origin, "rev-parse", "v1"));
});

test("a pinned commit is checked out on a fresh machine and on a snapshot's clone", async () => {
  const pinned = await git(origin, "rev-parse", "HEAD");
  await writeFile(path.join(origin, "app.txt"), "two\n");
  await git(origin, "commit", "-qam", "two");

  await checkout({ branch: "main", baseCommit: pinned });
  expect(await git(machine, "rev-parse", "HEAD")).toBe(pinned);

  // The snapshot's clone was left on a later commit.
  await git(machine, "checkout", "-q", "main");
  await checkout({ branch: "main", baseCommit: pinned });
  expect(await git(machine, "rev-parse", "HEAD")).toBe(pinned);
  expect(await readFile(path.join(machine, "app.txt"), "utf8")).toBe("one\n");
});

test("a refresh that cannot reach the repository fails instead of leaving stale code", async () => {
  await checkout();
  await rm(origin, { recursive: true, force: true });
  await expect(checkout()).rejects.toThrow();
});

test("preparing a workspace for a snapshot removes credentials and the agent's data", async () => {
  const home = path.join(root, "home");
  const files = [
    ".gitterm/opencode/credentials.json",
    ".gitterm/github/config.json",
    ".local/state/opencode/service.json",
    ".local/share/opencode/sessions.db",
    ".claude/.credentials.json",
    ".claude/projects/project/session.jsonl",
    ".claude.json",
    "xdg config/claude-code/.credentials.json",
    ".codex/auth.json",
    ".codex/sessions/2026/12/24/rollout.jsonl",
    ".t3/userdata/state.sqlite",
    ".t3/userdata/secrets/signing-key",
    ".pi/agent/auth.json",
    ".pi/agent/sessions/project/session.jsonl",
    ".gitterm/uploads/AbCd1234/screenshot.png",
  ];
  for (const file of [...files, "project/keep.txt"]) {
    await mkdir(path.dirname(path.join(home, file)), { recursive: true });
    await writeFile(path.join(home, file), "x");
  }
  // Only the scrub: the full command also stops the agent, which on a developer's machine
  // would stop their own OpenCode. Its own HOME and Git config keep it away from theirs.
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, "xdg config"),
    GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
  } as unknown as NodeJS.ProcessEnv;
  await execute("bash", ["-c", SCRUB_WORKSPACE_COMMAND], { env });
  for (const file of files)
    expect(await readFile(path.join(home, file), "utf8").catch(() => "gone")).toBe("gone");
  expect(await readFile(path.join(home, "project/keep.txt"), "utf8")).toBe("x");

  // A credential that cannot be removed fails the scrub, so no snapshot is taken.
  await mkdir(path.join(home, ".gitterm/github"), { recursive: true });
  await writeFile(path.join(home, ".gitterm/github/config.json"), "x");
  await chmod(path.join(home, ".gitterm/github"), 0o500);
  try {
    await expect(execute("bash", ["-c", SCRUB_WORKSPACE_COMMAND], { env })).rejects.toThrow();
  } finally {
    await chmod(path.join(home, ".gitterm/github"), 0o700);
  }
});
