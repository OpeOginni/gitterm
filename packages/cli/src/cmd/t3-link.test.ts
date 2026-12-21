import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import chalk from "chalk";

// No GitTerm server and no T3 Code: record what `gitterm t3 link` would create and link.
const created: Array<{ name: string; repo?: string }> = [];
mock.module("@gitterm/move/gitterm", () => ({
  gittermCloud: () => ({
    create: async (input: { name: string; repo?: string }) => {
      created.push(input);
      return "ws-1";
    },
    ready: async () => ({ url: "https://760d0112.gitterm.dev", directory: "/workspace/repo" }),
    machine: () => ({}),
    end: async () => {},
  }),
}));
mock.module("@gitterm/move/agents/t3", () => ({
  pairEnvironment: async (_machine: unknown, input: { name: string }) => ({
    environmentId: "env-1",
    environmentName: input.name,
    projectId: "project-1",
  }),
  unpairEnvironment: async () => {},
}));
const { runT3Link, t3LinkSource } = await import("./move.js");

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "gitterm-t3-link-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], { cwd });
function folder(name: string) {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const home = process.cwd();
let out: string[];
let errors: string[];
const spies: Array<{ mockRestore(): void }> = [];
beforeEach(() => {
  created.length = 0;
  out = [];
  errors = [];
  spies.push(
    spyOn(console, "log").mockImplementation((line: string) => void out.push(line)),
    spyOn(console, "error").mockImplementation((line: string) => void errors.push(line)),
    spyOn(process, "exit").mockImplementation(() => {
      throw new Error("exit");
    }),
  );
});
afterEach(() => {
  process.chdir(home);
  for (const spy of spies.splice(0)) spy.mockRestore();
});

async function link(
  cwd: string,
  args: { repo?: string | false; name?: string } = {},
  json = false,
) {
  process.chdir(cwd);
  await runT3Link({ access: "full-access", json, ...args }).catch(() => {});
}

test("outside a Git repository nothing is created, and the error says what to do", async () => {
  await link(folder("plain"));
  expect(created).toEqual([]);
  expect(errors.join("\n")).toContain("is not a Git repository");
  expect(errors.join("\n")).toContain("--no-repo");
});

test("in a repository with no commits nothing is created", async () => {
  const dir = folder("empty");
  git(dir, "init", "-q");
  await link(dir);
  expect(created).toEqual([]);
  expect(errors.join("\n")).toContain("has no commits yet");
  expect(errors.join("\n")).toContain("git commit");
});

test("a committed repository without a remote links under its project's name", async () => {
  const dir = folder("lone");
  git(dir, "init", "-q");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  await link(dir);
  expect(created).toEqual([expect.objectContaining({ name: "lone · GitTerm", repo: undefined })]);
  expect(out).toEqual([
    `${chalk.green("✔")} Linked "lone · GitTerm" to your T3 Code (rename with --name).`,
    "To move a thread: right-click it → Continue on another machine → lone · GitTerm",
    "Delete it when done: gitterm t3 unlink ws-1",
  ]);
  expect(out.join("\n")).toContain("gitterm t3 unlink ws-1");
});

test("--no-repo and --repo link without a local checkout", async () => {
  const dir = folder("anywhere");
  await link(dir, { repo: false });
  await link(dir, { repo: "https://github.com/acme/widgets.git" });
  expect(created).toEqual([
    expect.objectContaining({ name: "T3 Code · GitTerm", repo: undefined }),
    expect.objectContaining({
      name: "widgets · GitTerm",
      repo: "https://github.com/acme/widgets.git",
    }),
  ]);
});

test("--name names the workspace and T3 Code's machine", async () => {
  await link(folder("named"), { repo: false, name: "Big box" });
  expect(created).toEqual([expect.objectContaining({ name: "Big box" })]);
  expect(out[0]).toEndWith('Linked "Big box" to your T3 Code.');
});

test("--json keeps its fields and adds the name T3 Code shows", async () => {
  await link(folder("json"), { repo: false }, true);
  expect(JSON.parse(out.join("\n"))).toEqual({
    workspaceId: "ws-1",
    environmentId: "env-1",
    environmentName: "T3 Code · GitTerm",
    projectId: "project-1",
    url: "https://760d0112.gitterm.dev",
  });
});

test("a thread's worktree is named after its main checkout", async () => {
  const main = folder("widgets");
  git(main, "init", "-q");
  git(main, "commit", "-q", "--allow-empty", "-m", "init");
  const worktree = path.join(root, "t3-113d0c46");
  git(main, "worktree", "add", "-q", worktree);
  expect(await t3LinkSource(worktree)).toEqual({ repo: undefined, project: "widgets" });
});
