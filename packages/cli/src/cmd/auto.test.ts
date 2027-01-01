import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { computerSettings, setAuto } from "@gitterm/sdk";
import { runAutoHook, runSandboxAuto, setHooks } from "./auto.js";

const saved = { HOME: process.env.HOME };
const homes = { claude: process.env.CLAUDE_CONFIG_DIR, codex: process.env.CODEX_HOME };
let home: string;
let app: string;
const read = (...file: string[]) => JSON.parse(readFileSync(path.join(home, ...file), "utf8"));

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "gitterm-hooks-"));
  app = path.join(home, "app");
  mkdirSync(path.join(app, ".git"), { recursive: true });
  writeFileSync(path.join(app, "package.json"), '{"scripts":{"test":"vitest run"}}');
  process.env.HOME = home;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CODEX_HOME;
  setAuto(true);
});
afterEach(() => {
  Object.assign(process.env, saved);
  if (homes.claude !== undefined) process.env.CLAUDE_CONFIG_DIR = homes.claude;
  if (homes.codex !== undefined) process.env.CODEX_HOME = homes.codex;
  rmSync(home, { recursive: true, force: true });
});

test("hooks are added next to the user's own in Claude Code and Codex, and removed again", async () => {
  const mine = { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ command: "mine" }] }] } };
  const files = [
    [".claude", "settings.json"],
    [".codex", "hooks.json"],
  ] as const;
  for (const [directory, file] of files) {
    mkdirSync(path.join(home, directory));
    writeFileSync(path.join(home, directory, file), JSON.stringify(mine));
  }
  await setHooks(true, { HOME: home });
  await setHooks(true, { HOME: home });
  for (const file of files) expect(read(...file).hooks.PreToolUse).toHaveLength(2);
  expect(Object.keys(read(".codex", "hooks.json").hooks)).toEqual(["PreToolUse", "PostToolUse"]);
  await setHooks(false, { HOME: home });
  for (const file of files) expect(read(...file)).toEqual(mine);
});

test("only GitTerm's hook leaves a group it shares, and other settings stay", async () => {
  const gitterm = { type: "command", command: "gitterm auto-hook" };
  const mine = { type: "command", command: "mine", timeout: 5 };
  const settings = (hooks: object[]) => ({
    model: "opus",
    hooks: {
      PreToolUse: [{ matcher: "Bash", note: "kept", hooks }],
      Stop: [{ hooks: [mine] }],
    },
  });
  mkdirSync(path.join(home, ".claude"));
  const file = path.join(home, ".claude", "settings.json");
  writeFileSync(file, JSON.stringify(settings([mine, gitterm])));
  await setHooks(true, { HOME: home });
  expect(read(".claude", "settings.json").hooks.PreToolUse[0]).toEqual(
    settings([mine]).hooks.PreToolUse[0],
  );
  await setHooks(false, { HOME: home });
  expect(read(".claude", "settings.json")).toEqual(settings([mine]));
});

test("off turns automatic sending off even when a hooks file is not valid JSON", async () => {
  mkdirSync(path.join(home, ".claude"));
  const file = path.join(home, ".claude", "settings.json");
  const broken = '{ "hooks": "gitterm auto-hook", ';
  writeFileSync(file, broken);
  const error = spyOn(console, "error").mockImplementation(() => {});
  const exit = spyOn(process, "exit").mockImplementation((() => {}) as never);
  try {
    await runSandboxAuto({ state: "off" });
    expect(error.mock.calls[0]![0]).toContain("is not valid JSON");
    expect(exit).toHaveBeenCalledWith(1);
    expect(computerSettings().auto).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(broken);
  } finally {
    error.mockRestore();
    exit.mockRestore();
  }
});

test("a Codex command is timed from hook to hook, and changed in the form Codex takes", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const now = spyOn(Date, "now");
  const hook = (hook_event_name: string, id: string) =>
    runAutoHook(
      JSON.stringify({
        hook_event_name,
        cwd: app,
        turn_id: "t",
        tool_use_id: `${path.basename(home)}-${id}`,
        tool_input: { command: "npm test" },
      }),
    );
  try {
    now.mockReturnValue(1_000_000);
    await hook("PreToolUse", "1");
    now.mockReturnValue(1_062_000);
    await hook("PostToolUse", "1");
    const times = path.join(home, ".config", "gitterm", "run-times.json");
    const [[key, timing]] = Object.entries(JSON.parse(readFileSync(times, "utf8"))) as any;
    expect(timing).toEqual({ here: { ms: 62_000, at: 1_062_000 } });

    writeFileSync(
      times,
      JSON.stringify({ [key]: { ...timing, sandbox: { ms: 9_000, at: 1_062_000 } } }),
    );
    expect(log).not.toHaveBeenCalled();
    await hook("PreToolUse", "2");
    const { hookSpecificOutput: answer } = JSON.parse(log.mock.calls[0]![0]);
    expect(answer.permissionDecision).toBe("allow");
    expect(answer.updatedInput).toEqual({
      command: expect.stringContaining("run --or-local faster -- 'npm test'"),
    });
  } finally {
    log.mockRestore();
    now.mockRestore();
  }
});
