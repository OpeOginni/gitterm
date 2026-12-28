import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import chalk from "chalk";

// No GitTerm server and no T3 Code: record what `gitterm t3 link` would create and link.
// Spies, not mock.module: a module mock would stay in place for every test file run after
// this one in the same process.
const created: Array<{ name: string; repo?: string }> = [];
let existing: Array<Record<string, unknown>> = [];
let listed: { limit?: number } = {};
let t3Installed = true;
// The unlink picker: record what it offers and pick the second machine.
let offered: string[] = [];
let asked = "";
let offeredReturn = "";
let answers: boolean[] | null = null;
const questions: string[] = [];
const ended: string[] = [];
const sdk = await import("@gitterm/sdk");
const cloud = await import("@gitterm/move/gitterm");
const t3 = await import("@gitterm/move/agents/t3");
const ui = await import("../ui.js");
const fakes = [
  spyOn(sdk, "createGittermClient").mockImplementation(
    () =>
      ({
        workspaces: {
          get: async (id: string) => existing.find((w) => w.id === id) ?? { id, status: "running" },
          list: async (input: { limit?: number }) => ((listed = input), { workspaces: existing }),
          getRuntimeAccess: async (id: string) => ({ url: `https://${id}.gitterm.dev` }),
        },
      }) as never,
  ),
  spyOn(cloud, "gittermCloud").mockImplementation(
    () =>
      ({
        create: async (input: { name: string; repo?: string }) => {
          created.push(input);
          return "ws-1";
        },
        ready: async (id: string) => ({
          url: `https://${id}.gitterm.dev`,
          directory: "/workspace",
        }),
        machine: () => ({}),
        end: async (id: string) => void ended.push(id),
      }) as never,
  ),
  spyOn(t3, "t3Binary").mockImplementation(() => {
    if (!t3Installed) throw new Error("T3 Code's t3 command was not found.");
    return "t3";
  }),
  spyOn(t3, "pairEnvironment").mockImplementation(async (_machine, input) => ({
    environmentId: "env-1",
    environmentName: input.name ?? "",
    projectId: "project-1",
  })),
  spyOn(t3, "unpairEnvironment").mockImplementation(async () => {}),
  spyOn(ui, "choose").mockImplementation(async (_question, choices) => ((offered = choices), 1)),
  // Declines to move threads back first and agrees to the rest, unless `answers` is set:
  // then answers in that order and records the questions.
  spyOn(ui, "confirm").mockImplementation(async (question) => {
    if (answers) return (questions.push(question), answers.shift()!);
    return question.startsWith("Move threads")
      ? ((offeredReturn = question), false)
      : ((asked = question), true);
  }),
];
afterAll(() => fakes.forEach((fake) => fake.mockRestore()));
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
      chalk.dim("  Move threads back here: gitterm t3 return"),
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

test("another workspace for the same project gets the next free number, unless --name", async () => {
  existing = [
    { id: "a", name: "shop · GitTerm", status: "running" },
    { id: "b", name: "shop · GitTerm · 3", status: "paused" },
  ];
  const dir = folder("numbered");
  await link(dir, { repo: "https://github.com/acme/shop" });
  await link(dir, { repo: "https://github.com/acme/shop", name: "shop · GitTerm" });
  expect(created.map((input) => input.name)).toEqual(["shop · GitTerm · 2", "shop · GitTerm"]);
  expect(listed.limit).toBe(100);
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
      id: "1f2e3d4c-aaaa",
      name: "shop · GitTerm",
      status: "running",
      repositoryUrl: "https://github.com/acme/shop",
      startedAt: "2026-12-20T09:00:00Z",
    },
    {
      id: "9a8b7c6d-bbbb",
      name: "shop · GitTerm · 2",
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
  expect(offeredReturn).toBe("Move threads on shop · GitTerm · 2 back to this machine first?");
  expect(asked).toStartWith("Delete shop · GitTerm · 2?");
  expect(ended).toEqual(["9a8b7c6d-bbbb"]);
  expect(listed.limit).toBe(100);
});

test("unlink can clean up an older link after the workspace has terminated", async () => {
  existing = [{ id: "ws-old", status: "terminated", domain: "old.gitterm.dev" }];
  ended.length = 0;
  let url = "";
  spyOn(t3, "unpairEnvironment").mockImplementationOnce(async (_, legacyUrl) => {
    url = await legacyUrl();
  });
  await runT3Unlink({ workspaceId: "ws-old", json: true });
  expect(url).toBe("https://old.gitterm.dev");
  expect(ended).toEqual([]);
});

test("unlink by id waits until threads are back, then still asks before deleting", async () => {
  const closed: string[] = [];
  const way = spyOn(t3, "openReturn").mockImplementation(async () => ({
    name: "Laptop",
    existing: false,
    closed: new Promise<void>(() => {}),
    close: async () => void closed.push("ws-9"),
  }));
  // Move back: yes. Done: not yet, then yes. Delete: no.
  answers = [true, false, true, false];
  questions.length = 0;
  ended.length = 0;
  const tty = process.stdin.isTTY;
  process.stdin.isTTY = true;
  try {
    await runT3Unlink({ workspaceId: "ws-9" });
  } finally {
    process.stdin.isTTY = tty;
    answers = null;
    way.mockRestore();
  }
  expect(questions).toEqual([
    "Move threads on ws-9 back to this machine first?",
    "Done moving threads back?",
    "Done moving threads back?",
    "Delete ws-9? Work there that hasn't moved back is lost.",
  ]);
  expect(closed).toEqual(["ws-9"]);
  expect(ended).toEqual([]);
});

test("unlink by id still asks before deleting when threads stay there", async () => {
  // Move back: no. Delete: no.
  answers = [false, false];
  questions.length = 0;
  ended.length = 0;
  const tty = process.stdin.isTTY;
  process.stdin.isTTY = true;
  try {
    await runT3Unlink({ workspaceId: "ws-9" });
  } finally {
    process.stdin.isTTY = tty;
    answers = null;
  }
  expect(questions).toEqual([
    "Move threads on ws-9 back to this machine first?",
    "Delete ws-9? Work there that hasn't moved back is lost.",
  ]);
  expect(ended).toEqual([]);
});

test("unlink --pause only pauses", async () => {
  answers = [];
  questions.length = 0;
  ended.length = 0;
  const tty = process.stdin.isTTY;
  process.stdin.isTTY = true;
  try {
    await runT3Unlink({ workspaceId: "ws-9", pause: true });
  } finally {
    process.stdin.isTTY = tty;
    answers = null;
  }
  expect(questions).toEqual([]);
  expect(ended).toEqual(["ws-9"]);
});

describe("bad link flags stop the real CLI before it creates anything", () => {
  const cli = path.join(import.meta.dir, "..", "index.ts");
  // An unreachable server: if a check let one through, it could not create a workspace.
  const env = { ...process.env, GITTERM_SERVER_URL: "http://127.0.0.1:9", GITTERM_API_TOKEN: "x" };
  const run = (...args: string[]) =>
    spawnSync("bun", [cli, "t3", ...args], { cwd: root, env, encoding: "utf8" });
  const cases: Array<[string[], string]> = [
    [["--repo"], "--repo needs a repository URL"],
    [["--name"], "--name needs a name"],
    [["--repo", "https://github.com/a/b", "--no-repo"], "Pass --repo <url> or --no-repo, once"],
    [["--name", "A", "--name", "B"], "Pass --name once"],
    [["--name", "x".repeat(65)], "at most 64 characters"],
  ];
  for (const [flags, message] of cases) {
    test(message, () => {
      const result = run("link", ...flags);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(message);
    });
  }
  test("--json reports the error as JSON", () => {
    const json = run("link", "--json", "--name");
    expect(JSON.parse(json.stderr).error.message).toBe("--name needs a name.");
  });
  test("unlink without an id only asks in a terminal", () => {
    expect(run("unlink").stderr).toContain("gitterm t3 unlink <workspaceId>");
  });
});
