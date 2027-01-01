import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { autoRun, isAutoCheck, recordRun } from "./auto.js";
import { setAuto, setProjectFeatures } from "./project.js";

const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
let home: string;
let app: string;
/** This computer, as the rule sees it. */
let busy: boolean;
let freeGiB: number;
let clock = 0;
const spies = [
  spyOn(os, "cpus").mockImplementation(() => {
    clock += 100;
    const times = { user: busy ? clock : 0, nice: 0, sys: 0, idle: busy ? 0 : clock, irq: 0 };
    return [{ model: "", speed: 0, times }];
  }),
  spyOn(fs, "statfsSync").mockImplementation((() => ({
    bavail: freeGiB * 1024 ** 3,
    bsize: 1,
  })) as unknown as typeof fs.statfsSync),
];
afterAll(() => spies.forEach((spy) => spy.mockRestore()));

beforeEach(() => {
  busy = true;
  freeGiB = 50;
  home = mkdtempSync(path.join(tmpdir(), "gitterm-auto-"));
  app = path.join(home, "app");
  mkdirSync(path.join(app, "web"), { recursive: true });
  mkdirSync(path.join(app, ".git"));
  const scripts = {
    test: "vitest run",
    build: "vite build",
    lint: "eslint --fix .",
    check: "tsc --noEmit",
    "test:e2e": "playwright test",
  };
  for (const dir of [app, path.join(app, "web")])
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts }));
  writeFileSync(path.join(home, "gitterm"), "");
  process.env.HOME = home;
  process.env.PATH = home;
  setAuto(true);
});

afterEach(() => {
  Object.assign(process.env, saved);
  rmSync(home, { recursive: true, force: true });
});

/** What a command becomes on a busy computer, once it has been slow there. */
function afterSlowRun(command: string) {
  recordRun(command, app, 60_000, true);
  return autoRun(command, app);
}
const sent = (check: string, reason = "busy") => `gitterm run --or-local ${reason} -- '${check}'`;

test("only the checks in a shell line are sent, and the rest stays as it was", async () => {
  const lines: [string, string][] = [
    ["npm test", sent("npm test")],
    ["bun test ./src 2>&1 | tail -20", `${sent("bun test ./src 2>&1")} | tail -20`],
    ["cd web && pnpm run check && pnpm test", `cd web && ${sent("pnpm run check && pnpm test")}`],
    [
      `cd ${app}/web\nnpm test; echo "exit: $?"`,
      `cd ${app}/web\n${sent("npm test")}; echo "exit: $?"`,
    ],
    [
      "npm run check | tail -5; npm test | tail -5",
      `${sent("npm run check | tail -5; npm test")} | tail -5`,
    ],
    [
      "CI=1 npx vitest run -t 'a b' && git commit -m done",
      `${sent(`CI=1 npx vitest run -t '"'"'a b'"'"'`)} && git commit -m done`,
    ],
    [
      "cargo clippy --all-targets -- -D warnings",
      sent("cargo clippy --all-targets -- -D warnings"),
    ],
    [
      "bunx turbo run check-types test --filter=web",
      sent("bunx turbo run check-types test --filter=web"),
    ],
  ];
  await Promise.all(
    lines.map(async ([line, expected]) => expect(await afterSlowRun(line)).toBe(expected)),
  );
});

test("anything that writes files here, needs this computer or is unclear stays", async () => {
  for (const line of [
    "npm run build",
    "npm run build && npm test",
    "npm run lint",
    "npm run test:e2e",
    "npm run test:missing",
    "npx tsc -p .",
    "npx prettier --write .",
    "npx vitest run -u",
    "npx vitest",
    "npm test > out.log",
    "npm test &",
    "npm test -- $(git diff --name-only)",
    "DATABASE_URL=postgres://localhost/app npm test",
    "npx vitest run /tmp/other.test.ts",
    "git stash; npm test; git stash pop; npm test",
    "npm test; echo between; npm run check",
    "npm test | grep $NAME; npm run check",
    "npm test && node dist/index.js",
    "GITTERM_LOCAL=1 npm test",
    "echo 'npm test'",
    "cat <<'EOF'\nnpm test\nEOF",
  ])
    expect([line, await afterSlowRun(line)]).toEqual([line, undefined]);
});

test("a command that may hold a secret stays here, and no command is written to disk", async () => {
  const file = path.join(home, ".config", "gitterm", "run-times.json");
  for (const line of [
    "API_TOKEN=secret npm test",
    "env API_TOKEN=secret npm test",
    "CI=1 DATABASE_URL=secret npx vitest run",
    "npm run check && API_TOKEN=secret npm test",
    "npm test -- --api-key secret",
    "npm test -- --url=https://me:secret@example.com",
  ])
    expect([line, await afterSlowRun(line)]).toEqual([line, undefined]);
  expect(existsSync(file)).toBe(false);

  expect(await afterSlowRun("npm test -- token.test.ts")).toBe(sent("npm test -- token.test.ts"));
  expect(readFileSync(file, "utf8")).not.toMatch(/npm|token|app/);

  // Timings from before commands were hashed go with the next write.
  const old = { [`${app} API_TOKEN=secret npm test`]: { here: { ms: 60_000, at: Date.now() } } };
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...old }));
  recordRun("npm run check", app, 60_000, true);
  expect(Object.keys(JSON.parse(readFileSync(file, "utf8")))).toHaveLength(2);
  expect(readFileSync(file, "utf8")).not.toContain("secret");
});

test("a package script that builds or sets a possible secret stays here, however it gets there", async () => {
  const withScripts = (scripts: Record<string, string | undefined>) => {
    writeFileSync(path.join(app, "package.json"), JSON.stringify({ scripts }));
    return afterSlowRun("npm test");
  };
  for (const scripts of [
    { test: "npm run build && jest" },
    { test: "tsc && node --test dist" },
    { test: "run-s build unit" },
    { test: "tsc -p ." },
    { test: "API_TOKEN=secret jest" },
    { test: "cross-env API_TOKEN=secret jest" },
    { test: "npm run test:unit", "test:unit": "API_TOKEN=secret jest" },
    { test: "turbo run build test" },
    { test: "jest", pretest: "npm run build" },
    { test: "npm run test:unit", "test:unit": "npm run build && jest" },
  ])
    expect([scripts, await withScripts(scripts)]).toEqual([scripts, undefined]);
  for (const scripts of [
    { test: "node --test" },
    { test: "NODE_ENV=test jest --passWithNoTests build.test.ts && eslint ." },
    { test: "npm run lint && cd web && npm run check", lint: "eslint ." },
    { test: "pnpm -r test" },
  ])
    expect([scripts, await withScripts(scripts)]).toEqual([scripts, sent("npm test")]);
});

test("only a whole command made of checks qualifies for automatic sending's approval", () => {
  for (const command of ["npm test", "npm run check | tail -5; npm test 2>&1"])
    expect([command, isAutoCheck(command, app)]).toEqual([command, true]);
  for (const command of [
    "true",
    "npm run build",
    "cd web && npm test",
    "npm test; echo done",
    "npm test | tail -5",
    "npm test && git push",
    "npm test; echo between; npm test",
  ])
    expect([command, isAutoCheck(command, app)]).toEqual([command, false]);
});

test("a check stays here unless there is a reason to send it", async () => {
  const run = () => autoRun("npm test", app);
  busy = false;
  expect(await run()).toBeUndefined();
  recordRun("npm test", app, 60_000, true);
  expect(await run()).toBeUndefined();

  busy = true;
  expect(await run()).toBe(sent("npm test"));
  busy = false;
  recordRun("npm test", app, 50_000, true, "sandbox");
  expect(await run()).toBeUndefined();
  recordRun("npm test 2>&1", app, 40_000, true, "sandbox");
  expect(await run()).toBe(sent("npm test", "faster"));
  freeGiB = 1;
  expect(await run()).toBe(sent("npm test", "disk"));

  // Once it ran quickly here, a slower run later was this computer being busy.
  recordRun("npm test", app, 4_000, true);
  recordRun("npm test", app, 90_000, true);
  busy = true;
  expect(await run()).toBeUndefined();
});

test("nothing is sent in a project that is turned off, or while automatic sending is off", async () => {
  freeGiB = 1;
  expect(await autoRun("npm test", app)).toBe(sent("npm test", "disk"));
  setProjectFeatures(app, ["sandbox"], false);
  expect(await autoRun("npm test", app)).toBeUndefined();
  setProjectFeatures(app, ["sandbox"], true);
  setAuto(false);
  expect(await autoRun("npm test", app)).toBeUndefined();
});
