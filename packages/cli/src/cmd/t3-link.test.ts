import { afterAll, afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import chalk from "chalk";

// No GitTerm server and no T3 Code: record what `gitterm t3 link` would create and link.
const created: Array<{ name: string; repo?: string }> = [];
let existing: Array<Record<string, unknown>> = [];
let t3Installed = true;
const actual = await import("@gitterm/sdk");
mock.module("@gitterm/sdk", () => ({
  ...actual,
  createGittermClient: () => ({
    workspaces: {
      list: async () => ({ workspaces: existing }),
      getRuntimeAccess: async (id: string) => ({ url: `https://${id}.gitterm.dev` }),
    },
  }),
}));
mock.module("@gitterm/move/gitterm", () => ({
  gittermCloud: () => ({
    create: async (input: { name: string; repo?: string }) => {
      created.push(input);
      return "ws-1";
    },
    ready: async (id: string) => ({ url: `https://${id}.gitterm.dev`, directory: "/workspace" }),
    machine: () => ({}),
    end: async (id: string) => void ended.push(id),
  }),
}));
mock.module("@gitterm/move/agents/t3", () => ({
  t3Binary: () => {
    if (!t3Installed) throw new Error("T3 Code's t3 command was not found.");
    return "t3";
  },
  // This T3 Code links every workspace but ws-elsewhere.
  linkedAt: async (url: string) => (url.includes("ws-elsewhere") ? undefined : { url }),
  pairEnvironment: async (_machine: unknown, input: { name: string }) => ({
    environmentId: "env-1",
    environmentName: input.name,
    projectId: "project-1",
  }),
  unpairEnvironment: async () => {},
}));
// The unlink picker: record what it offers and pick the second machine.
let offered: string[] = [];
const ended: string[] = [];
const ui = await import("../ui.js");
mock.module("../ui.js", () => ({
  ...ui,
  choose: async (_question: string, choices: string[]) => ((offered = choices), 1),
  confirm: async () => true,
}));
const { runT3Link, runT3Unlink, t3LinkSource } = await import("./move.js");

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
  existing = [];
  t3Installed = true;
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
  args: { repo?: string | false; name?: string; new?: boolean } = {},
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
  expect(errors.join("\n")).toContain('git commit --allow-empty -m "Initial commit"');
});

test("without T3 Code installed nothing is created", async () => {
  t3Installed = false;
  await link(folder("no-t3"), { repo: false });
  expect(created).toEqual([]);
  expect(errors.join("\n")).toContain("t3 command was not found");
});

test("a committed repository without a remote links under its project's name", async () => {
  const dir = folder("lone");
  git(dir, "init", "-q");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  await link(dir);
  expect(created).toEqual([expect.objectContaining({ name: "lone · GitTerm", repo: undefined })]);
  const machine = chalk.bold("lone · GitTerm");
  expect(out).toEqual([
    `${chalk.green("✔")} Cloud workspace ready`,
    [
      "",
      `  Machine   ${machine}`,
      "",
      "  In T3 Code, right-click your thread and choose",
      `  ${chalk.bold("Continue on another machine → lone · GitTerm")}`,
      "",
      chalk.dim("  Delete workspace: gitterm t3 unlink ws-1"),
    ].join("\n"),
  ]);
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
});

test("a long project name is cut to T3 Code's 64 characters, keeping ' · GitTerm'", async () => {
  await link(folder("long"), { repo: `https://github.com/acme/${"x".repeat(80)}` });
  expect(created[0]!.name).toHaveLength(64);
  expect(created[0]!.name).toEndWith("x · GitTerm");
});

test("a workspace of the same name linked here is reused; --new makes another", async () => {
  existing = [
    { id: "ws-elsewhere", name: "T3 Code · GitTerm", status: "running" },
    { id: "ws-old", name: "T3 Code · GitTerm", status: "paused" },
  ];
  await link(folder("again"), { repo: false });
  expect(created).toEqual([]);
  expect(out[0]).toContain("is already linked");
  expect(out[1]).toContain("gitterm t3 link --new");
  expect(out[1]).toContain("gitterm t3 unlink ws-old");
  await link(folder("again"), { repo: false, new: true });
  expect(created).toEqual([expect.objectContaining({ name: "T3 Code · GitTerm" })]);
});

test("--json keeps its fields and adds the name T3 Code shows", async () => {
  await link(folder("json"), { repo: false }, true);
  expect(JSON.parse(out.join("\n"))).toEqual({
    workspaceId: "ws-1",
    environmentId: "env-1",
    environmentName: "T3 Code · GitTerm",
    projectId: "project-1",
    url: "https://ws-1.gitterm.dev",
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

test("unlink without an id lists the T3 machines with what tells them apart", async () => {
  existing = [
    {
      id: "ws-a",
      name: "shop · GitTerm",
      status: "running",
      repositoryUrl: "https://github.com/acme/shop",
      startedAt: "2026-12-20T09:00:00Z",
    },
    {
      id: "ws-b",
      name: "shop · GitTerm",
      status: "paused",
      repositoryUrl: null,
      startedAt: "2026-12-21T15:30:00Z",
    },
  ];
  const tty = process.stdin.isTTY;
  process.stdin.isTTY = true;
  try {
    await runT3Unlink({});
  } finally {
    process.stdin.isTTY = tty;
  }
  expect(offered[0]).toContain("running · github.com/acme/shop · created ");
  expect(offered[1]).toContain("paused · no checkout · created ");
  expect(ended).toEqual(["ws-b"]);
});

test("bad link flags stop the real CLI before it creates anything", () => {
  const cli = path.join(import.meta.dir, "..", "index.ts");
  // An unreachable server: if a check let one through, it could not create a workspace.
  const env = { ...process.env, GITTERM_SERVER_URL: "http://127.0.0.1:9", GITTERM_API_TOKEN: "x" };
  const cases: Array<[string[], string]> = [
    [["--repo"], "--repo needs a repository URL"],
    [["--name"], "--name needs a name"],
    [["--repo", "https://github.com/a/b", "--no-repo"], "Pass --repo <url> or --no-repo, once"],
    [["--name", "A", "--name", "B"], "Pass --name once"],
    [["--name", "x".repeat(65)], "at most 64 characters"],
  ];
  for (const [flags, message] of cases) {
    const run = spawnSync("bun", [cli, "t3", "link", ...flags], {
      cwd: root,
      env,
      encoding: "utf8",
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(message);
  }
  // Unlink without an id only asks in a terminal.
  const unlink = spawnSync("bun", [cli, "t3", "unlink"], { cwd: root, env, encoding: "utf8" });
  expect(unlink.stderr).toContain("gitterm t3 unlink <workspaceId>");
});
