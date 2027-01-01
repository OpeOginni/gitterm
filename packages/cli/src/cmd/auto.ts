import { existsSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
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
 * Claude Code runs this around every shell command, so the shell looks for a test or check
 * first: starting Node each time would slow all of them down.
 */
const HOOK = `input=$(cat); case "$input" in *test*|*check*|*lint*|*types*|*tsc*|*clippy*|*jest*) printf %s "$input" | gitterm auto-hook;; esac`;
const IS_HOOK = /\bgitterm auto-hook\b/;

type HookInput = {
  hook_event_name?: string;
  cwd?: string;
  tool_input?: { command?: string; timeout?: number; run_in_background?: boolean };
  duration_ms?: number;
};

/**
 * A shell command an agent is about to run, or ran, in the form Claude Code's hooks use; Pi's
 * extension passes the same as an argument. Any trouble leaves the command as it was.
 */
export async function runAutoHook(given?: string) {
  try {
    const input = JSON.parse(given ?? readFileSync(0, "utf8")) as HookInput;
    const { command, run_in_background } = input.tool_input ?? {};
    const cwd = input.cwd ?? process.cwd();
    if (!command) return;
    if (input.hook_event_name !== "PreToolUse") {
      if (input.duration_ms !== undefined && !run_in_background)
        recordRun(command, cwd, input.duration_ms, input.hook_event_name === "PostToolUse");
      return;
    }
    const sent = await autoRun(command, cwd);
    if (!sent) return;
    console.log(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          updatedInput: {
            ...input.tool_input,
            command: sent,
            timeout: Math.max(input.tool_input?.timeout ?? 0, RUN_TIMEOUT_MS),
          },
        },
      }),
    );
  } catch {
    // The agent's command matters more than where it runs.
  }
}

type HookGroup = { matcher?: string; hooks?: { command?: string }[] };
type ClaudeSettings = { hooks?: Record<string, HookGroup[]> };

/** Adds GitTerm's hooks to Claude Code's settings where it is used, or removes them. */
export async function setClaudeHooks(on: boolean, env: NodeJS.ProcessEnv = process.env) {
  const directory = env.CLAUDE_CONFIG_DIR || path.join(env.HOME || homedir(), ".claude");
  if (!existsSync(directory)) return;
  const file = path.join(directory, "settings.json");
  const text = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  if (!on && !IS_HOOK.test(text)) return;
  let settings: ClaudeSettings;
  try {
    settings = JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not valid JSON, so it was left as it is.`, { cause: error });
  }
  const hooks = { ...settings.hooks };
  for (const event of ["PreToolUse", "PostToolUse", "PostToolUseFailure"]) {
    const others = (hooks[event] ?? []).flatMap((group) => {
      const kept = group.hooks?.filter(({ command }) => !IS_HOOK.test(command ?? ""));
      if (kept?.length === group.hooks?.length) return [group];
      return kept?.length ? [{ ...group, hooks: kept }] : [];
    });
    const ours = {
      matcher: "Bash",
      hooks: [
        { type: "command", command: HOOK, ...(event === "PreToolUse" ? {} : { async: true }) },
      ],
    };
    if (on) hooks[event] = [...others, ours];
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
      await setClaudeHooks(true);
      setAuto(true, approved);
    } else if (args.state === "off") {
      // First, so a hooks file that can't be changed doesn't keep it on.
      setAuto(false);
      await setClaudeHooks(false);
    }
    const { auto } = computerSettings();
    if (args.json) return printJson({ auto });
    console.log(
      auto
        ? "On: slow tests and checks run in a sandbox when this computer is busy, its disk is nearly full, or a sandbox was faster. Otherwise they run here. Agents that are open need a restart."
        : "Off: everything runs here unless you or your agent use `gitterm run`.",
    );
  } catch (error) {
    handleError(error, args.json);
  }
}
