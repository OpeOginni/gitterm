import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

let home: string;
beforeAll(() => {
  home = mkdtempSync(path.join(tmpdir(), "gitterm-return-cli-"));
  const moves = path.join(home, ".config", "gitterm", "moves");
  mkdirSync(moves, { recursive: true });
  for (const [workspaceId, agent, localRef] of [
    ["ws-opencode", "opencode", "ses_1"],
    ["ws-pi", "pi", "pi_1"],
  ])
    writeFileSync(
      path.join(moves, `${workspaceId}.json`),
      JSON.stringify({
        workspaceId,
        agent,
        localRef,
        root: home,
        movedAt: "2026-01-01T00:00:00.000Z",
      }),
    );
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

/** Runs the real CLI, signed out, so a return that passes the check stops at signing in. */
function gittermReturn(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync(
    process.execPath,
    [path.join(import.meta.dir, "../index.ts"), "return", "--json", ...args],
    { cwd: home, env: { PATH: process.env.PATH, HOME: home, ...env }, encoding: "utf8" },
  );
  return { status: result.status, output: result.stdout + result.stderr };
}

const noReturnStarted = () =>
  !readdirSync(path.join(home, ".config", "gitterm")).some((name) => name.startsWith("return-"));

test.each([
  ["the current session", [], { OPENCODE_SESSION_ID: "ses_1" }],
  ["its workspace by id", ["ws-opencode"], { OPENCODE_SESSION_ID: "ses_1" }],
  ["with --force", ["--force"], { OPENCODE_SESSION_ID: "ses_1" }],
  ["with --detached", ["--detached"], { OPENCODE_SESSION_ID: "ses_1" }],
  [
    "OpenCode started from Pi",
    ["ws-opencode"],
    { OPENCODE_SESSION_ID: "ses_1", PI_SESSION_ID: "pi_2" },
  ],
  ["a Pi session", [], { PI_SESSION_ID: "pi_1" }],
])("a return from inside the session is left to /cloud-return: %s", (_, args, env) => {
  const { status, output } = gittermReturn(args, env as Record<string, string>);
  expect(status).toBe(1);
  expect(output).toContain("/cloud-return");
  expect(noReturnStarted()).toBe(true);
});

test.each([
  ["a terminal", {}],
  ["another OpenCode session", { OPENCODE_SESSION_ID: "ses_2" }],
])("a return from %s goes ahead", (_, env) => {
  const { output } = gittermReturn(["ws-opencode"], env as Record<string, string>);
  expect(output).toContain("gitterm login");
  expect(output).not.toContain("/cloud-return");
  expect(existsSync(path.join(home, ".config", "gitterm", "return-ws-opencode.log"))).toBe(false);
});
