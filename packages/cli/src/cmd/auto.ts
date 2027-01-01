import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import {
  ACCOUNT_DEFAULT,
  autoRun,
  computerSettings,
  projectApproves,
  recordRun,
  setAuto,
} from "@gitterm/sdk";
import { describeSandboxAccount, resolveSandboxAccount } from "@gitterm/sdk/sandbox";
import { confirm, handleError, printJson } from "../ui.js";
import { onPath } from "./move.js";
import { loadSettings, type Approval, type Common } from "./sandbox.js";

/** What a shell tool may run: Claude Code's default limit cuts a first run short. */
const RUN_TIMEOUT_MS = 600_000;

/**
 * Claude Code and Codex run this around every shell command, so the shell looks for a test or
 * check first: starting Node each time would slow all of them down.
 */
const HOOK = `input=$(cat); case "$input" in *test*|*check*|*lint*|*types*|*tsc*|*clippy*|*jest*) printf %s "$input" | gitterm auto-hook;; esac`;
const IS_HOOK = /\bgitterm auto-hook\b/;

type HookInput = {
  hook_event_name?: string;
  cwd?: string;
  tool_input?: { command?: string; timeout?: number; run_in_background?: boolean };
  duration_ms?: number;
  tool_use_id?: string;
  /** Only Codex sends this. */
  turn_id?: string;
};

/** Codex doesn't say how long a command took, so its start is kept until it ends. */
const startFile = (id: string) => path.join(tmpdir(), `gitterm-check-${encodeURIComponent(id)}`);

function sinceStart(id: string): number | undefined {
  const file = startFile(id);
  if (!existsSync(file)) return undefined;
  const began = Number(readFileSync(file, "utf8"));
  rmSync(file);
  return Date.now() - began;
}

/**
 * A shell command an agent is about to run, or ran, in the form Claude Code's and Codex's hooks
 * use; Pi's extension passes the same as an argument. Any trouble leaves the command as it was.
 */
export async function runAutoHook(given?: string) {
  try {
    const input = JSON.parse(given ?? readFileSync(0, "utf8")) as HookInput;
    const { command, run_in_background } = input.tool_input ?? {};
    const cwd = input.cwd ?? process.cwd();
    if (!command) return;
    const codex = input.turn_id !== undefined;
    const id = input.tool_use_id ?? "";
    if (input.hook_event_name !== "PreToolUse") {
      const ms = codex ? sinceStart(id) : input.duration_ms;
      // Codex doesn't say whether the command worked, so a quick run of its is never counted.
      const succeeded = !codex && input.hook_event_name === "PostToolUse";
      if (ms !== undefined && !run_in_background) recordRun(command, cwd, ms, succeeded);
      return;
    }
    const sent = await autoRun(command, cwd);
    if (!sent) {
      if (codex) writeFileSync(startFile(id), String(Date.now()), { flag: "wx" });
      return;
    }
    console.log(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          ...(codex
            ? // Codex takes a changed command only with "allow", and still asks what it would have.
              { permissionDecision: "allow", updatedInput: { command: sent } }
            : {
                updatedInput: {
                  ...input.tool_input,
                  command: sent,
                  timeout: Math.max(input.tool_input?.timeout ?? 0, RUN_TIMEOUT_MS),
                },
              }),
        },
      }),
    );
  } catch {
    // The agent's command matters more than where it runs.
  }
}

type HookGroup = { matcher?: string; hooks?: { command?: string }[] };
type HooksFile = { hooks?: Record<string, HookGroup[]> };

/** Where agents keep hooks, in the same form. */
const claudeHome = (env: NodeJS.ProcessEnv) =>
  env.CLAUDE_CONFIG_DIR || path.join(env.HOME || homedir(), ".claude");
const codexHome = (env: NodeJS.ProcessEnv) =>
  env.CODEX_HOME || path.join(env.HOME || homedir(), ".codex");

/** Adds GitTerm's hooks to Claude Code and Codex where they are used, or removes them. */
export async function setHooks(on: boolean, env: NodeJS.ProcessEnv = process.env) {
  const before = { type: "command", command: HOOK };
  const after = { ...before, async: true };
  await setHooksIn(path.join(claudeHome(env), "settings.json"), on, {
    PreToolUse: before,
    PostToolUse: after,
    PostToolUseFailure: after,
  });
  // Codex ends hooks in the background when it quits, which would lose the last command's time.
  await setHooksIn(path.join(codexHome(env), "hooks.json"), on, {
    PreToolUse: before,
    PostToolUse: before,
  });
}

async function setHooksIn(file: string, on: boolean, ours: Record<string, object>) {
  if (!existsSync(on ? path.dirname(file) : file)) return;
  const text = existsSync(file) ? await readFile(file, "utf8") : "{}";
  if (!on && !IS_HOOK.test(text)) return;
  let settings: HooksFile;
  try {
    settings = JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not valid JSON, so it was left as it is.`, { cause: error });
  }
  const hooks = { ...settings.hooks };
  for (const [event, hook] of Object.entries(ours)) {
    const others = (hooks[event] ?? []).flatMap((group) => {
      const kept = group.hooks?.filter(({ command }) => !IS_HOOK.test(command ?? ""));
      if (kept?.length === group.hooks?.length) return [group];
      return kept?.length ? [{ ...group, hooks: kept }] : [];
    });
    if (on) hooks[event] = [...others, { matcher: "Bash", hooks: [hook] }];
    else if (others.length) hooks[event] = others;
    else delete hooks[event];
  }
  const { hooks: _, ...rest } = settings;
  const next = JSON.stringify(Object.keys(hooks).length ? { ...rest, hooks } : rest, null, 2);
  await writeFile(file, `${next}\n`);
}

/**
 * Asks once to send files without asking again, and returns what was approved. `--yes` is the
 * user's answer from elsewhere.
 */
async function askToSend(args: Common & Approval): Promise<string | undefined> {
  const account = await resolveSandboxAccount(await loadSettings(), args.account);
  const scope = `${account.name}/${ACCOUNT_DEFAULT}`;
  const computer = computerSettings();
  if (computer.autoApproved === scope || projectApproves(computer, scope)) return undefined;
  const question = `Send tests and checks to a sandbox by themselves when this computer is busy or its disk is nearly full, in every project here? That sends the project's files, charged to ${describeSandboxAccount(account).chargedTo}.`;
  if (!args.yes) {
    if (args.json || !process.stdin.isTTY)
      throw Object.assign(
        new Error(`Needs the user's approval: ${question} Ask them, then run again with --yes.`),
        { code: "NEEDS_APPROVAL", details: { question } },
      );
    if (!(await confirm(question))) throw new Error("Not approved.");
  }
  return scope;
}

/** `gitterm sandbox auto on|off`: whether agents' tests and checks are sent when this computer can't take them well. */
export async function runSandboxAuto(args: Common & Approval & { state?: string }) {
  try {
    if (args.state === "on") {
      if (!onPath())
        throw new Error(
          "Your agents need the gitterm command first: npm install -g @gitterm/cli@latest",
        );
      const approved = await askToSend(args);
      await setHooks(true);
      setAuto(true, approved);
    } else if (args.state === "off") {
      // First, so a hooks file that can't be changed doesn't keep it on.
      setAuto(false);
      await setHooks(false);
    }
    const { auto } = computerSettings();
    if (args.json) return printJson({ auto });
    console.log(
      auto
        ? "On: slow tests and checks run in a sandbox when this computer is busy, its disk is nearly full, or a sandbox was faster. Otherwise they run here. Agents that are open need a restart."
        : "Off: everything runs here unless you or your agent use `gitterm run`.",
    );
    if (args.state === "on" && existsSync(codexHome(process.env)))
      console.log("Codex ignores new hooks until you trust them: run /hooks in Codex once.");
  } catch (error) {
    handleError(error, args.json);
  }
}
