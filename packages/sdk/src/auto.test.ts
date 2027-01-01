import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { autoRun, recordRun } from "./auto.js";
import { setAuto, setProjectFeatures } from "./project.js";

const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
let home: string;
let app: string;

beforeEach(() => {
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

/** What a command becomes once it has been slow here. */
function afterSlowRun(command: string) {
  recordRun(command, app, 60_000, true);
  return autoRun(command, app);
}
const sent = (check: string) => `gitterm run --or-local -- '${check}'`;

test("only the checks in a shell line are sent, and the rest stays as it was", () => {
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
  for (const [line, expected] of lines) expect(afterSlowRun(line)).toBe(expected);
});

test("anything that writes files here, needs this computer or is unclear stays", () => {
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
    "npm test && node dist/index.js",
    "GITTERM_LOCAL=1 npm test",
    "echo 'npm test'",
    "cat <<'EOF'\nnpm test\nEOF",
  ])
    expect([line, afterSlowRun(line)]).toEqual([line, undefined]);
});

test("a check is sent only after it was slow here, in projects that allow it, while switched on", () => {
  recordRun("npm test", app, 4_000, true);
  expect(autoRun("npm test", app)).toBeUndefined();
  recordRun("npm test | tail -5", app, 45_000, false);
  expect(autoRun("npm test", app)).toBe(sent("npm test"));

  setProjectFeatures(app, ["sandbox"], false);
  expect(autoRun("npm test", app)).toBeUndefined();
  setProjectFeatures(app, ["sandbox"], true);
  setAuto(false);
  expect(autoRun("npm test", app)).toBeUndefined();
});
