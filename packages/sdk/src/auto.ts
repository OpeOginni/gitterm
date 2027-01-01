import { existsSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { computerSettings, projectSettings, projectsFilePath, sharedCheckout } from "./project.js";

/**
 * Sends a slow test, lint or type check to `gitterm run` without the agent asking for it, when the
 * user switched that on (`gitterm sandbox auto on`). Agents' hooks call `autoRun` before a shell
 * command and `recordRun` after it, so what counts as slow is what was slow here last time.
 *
 * Only commands whose result is their output are sent. A build's files would stay in the sandbox,
 * where a later local step could silently use an older copy.
 */

const SLOW_MS = 30_000;
/** Below this, a check that was never timed here is sent rather than tried. */
const LOW_DISK_BYTES = 5 * 1024 ** 3;
/** A project can get faster, so an old timing is measured again. */
const TIMING_MS = 30 * 24 * 60 * 60_000;
const MAX_TIMINGS = 200;

type Part = { words: string[]; start: number; end: number; operator: string; expands: boolean };

/** The simple commands in a shell line, or undefined for anything less than plain. */
function parse(command: string): Part[] | undefined {
  const parts: Part[] = [];
  let words: string[] = [];
  let word: string | undefined;
  let start = -1;
  let end = 0;
  let operator = "";
  let expands = false;
  const endWord = () => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const endPart = (next: string) => {
    endWord();
    if (words.length) parts.push({ words, start, end, operator, expands });
    else if (next !== "\n" && next !== "") return false;
    words = [];
    start = -1;
    expands = false;
    operator = next;
    return true;
  };
  for (let i = 0; i < command.length; i++) {
    const rest = command.slice(i);
    const redirect = /^(?:2>&1|(?:[12&]?)>\s*\/dev\/null)(?=[\s;|&]|$)/.exec(
      word === undefined ? rest : "",
    );
    if (redirect) {
      i += redirect[0].length - 1;
      end = i + 1;
      continue;
    }
    const split = /^(?:&&|\|\||[;|\n])/.exec(rest)?.[0];
    if (split) {
      if (!endPart(split)) return undefined;
      i += split.length - 1;
      continue;
    }
    const char = command[i]!;
    if (/\s/.test(char)) {
      endWord();
      continue;
    }
    if (rest.startsWith("\\\n")) {
      endWord();
      i++;
      continue;
    }
    if (word === undefined && /[#~]/.test(char)) return undefined;
    if (start < 0) start = i;
    if (char === "'" || char === '"') {
      const close = command.indexOf(char, i + 1);
      if (close < 0) return undefined;
      const text = command.slice(i + 1, close);
      if (char === '"') {
        if (/[`\\]|\$\(/.test(text)) return undefined;
        expands ||= text.includes("$");
      }
      word = (word ?? "") + text;
      i = close;
    } else if (char === "$") {
      if (command[i + 1] === "(") return undefined;
      expands = true;
      word = `${word ?? ""}$`;
    } else if (/[`\\(){}<>&]/.test(char)) return undefined;
    else word = (word ?? "") + char;
    end = i + 1;
  }
  return endPart("") ? parts : undefined;
}

const CHECK_NAME = /^(test|tests|check|lint|typecheck|type-check|types|tsc|vitest|jest)([:-].+)?$/;
/** Flags and tools that change files here, never end, or need this computer. */
const STAYS =
  /(^|\s)(--(fix|write|watch|update|ui|open|headed|inspect|debug|coverage|bless|accept)\w*|-[uw])\b|\b(docker|playwright|cypress|xcodebuild|nodemon|localhost|127\.0\.0\.1|cp|mv|rm|mkdir)\b|>/i;
const TAKES_VALUE = /^(--cwd|--prefix|--dir|-C|--filter|-F|--workspace)$/;
const IN_DIRECTORY = /^(--cwd|--prefix|--dir|-C)$/;

/** What a package script runs, or undefined when its package can't be told from here. */
function scriptText(directory: string, name: string): string | null | undefined {
  try {
    const { scripts } = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
    return scripts?.[name] ?? null;
  } catch {
    return undefined;
  }
}

/** A test, lint or type check whose only result is its output, for tools `gitterm run` installs. */
function isCheck(all: string[], directory: string): boolean {
  const text = all.join(" ");
  if (STAYS.test(text) || all.some((word) => /^\/|=\/|\$/.test(word))) return false;
  let words = [...all];
  while (/^\w+=/.test(words[0] ?? "") || words[0] === "time" || words[0] === "env") words.shift();
  if (words[0] === "timeout") words = words.slice(2);
  if (/^(npx|bunx)$/.test(words[0] ?? "")) words.shift();
  else if (/^(pnpm|yarn|bun) (exec|dlx|x) /.test(words.join(" "))) words = words.slice(2);
  const [tool, ...args] = words;

  if (tool === "cargo") return /^(test|check|clippy|nextest)$/.test(args[0] ?? "");
  if (tool === "tsc") return args.includes("--noEmit");
  if (tool === "vitest") return args[0] === "run" || args.includes("--run");
  if (tool === "biome") return /^(check|lint|ci)$/.test(args[0] ?? "");
  if (tool === "prettier") return args.includes("--check") || args.includes("-c");
  if (/^(jest|mocha|eslint|oxlint)$/.test(tool ?? "")) return true;
  if (tool === "turbo") {
    const tasks = args.filter(
      (arg, i) => !arg.startsWith("-") && !TAKES_VALUE.test(args[i - 1] ?? ""),
    );
    if (tasks[0] === "run") tasks.shift();
    return tasks.length > 0 && tasks.every((task) => CHECK_NAME.test(task));
  }
  if (!/^(npm|pnpm|yarn|bun)$/.test(tool ?? "")) return false;

  let known = true;
  let at = directory;
  let i = 0;
  for (; args[i]?.startsWith("-"); i++) {
    const [flag, value] = args[i]!.split("=");
    if (!TAKES_VALUE.test(flag!)) continue;
    const given = value ?? args[++i] ?? "";
    if (IN_DIRECTORY.test(flag!)) at = path.resolve(at, given);
    else known = false;
  }
  if (args[i] === "run") i++;
  else if (tool === "bun") return args[i] === "test";
  const name = args[i] ?? "";
  if (!CHECK_NAME.test(name)) return false;
  const script = known ? scriptText(at, name) : undefined;
  return script === undefined ? !known : script !== null && !STAYS.test(script);
}

/** Commands that neither change what a check sees nor need the files it wrote. */
const HARMLESS = /^(cd|echo|true|set|tail|head|grep|egrep|wc|sort|uniq|cut|git|exit)$/;
/** Of those, what only works here, so it can't sit between two checks sent together. */
const ONLY_HERE = /^(cd|set|git|exit)$/;

type Check = { text: string; start: number; end: number; directory: string };

/** From the first check in a shell line to the last, when everything around them can stay here. */
function findCheck(command: string, cwd: string): Check | undefined {
  if (/\bGITTERM_LOCAL=/.test(command)) return undefined;
  const parts = parse(command);
  if (!parts) return undefined;
  let directory = cwd;
  let first: Part | undefined;
  let last: Part | undefined;
  let split = false;
  for (const part of parts) {
    const name = part.words[0]!;
    if (!part.expands && part.operator !== "|" && isCheck(part.words, directory)) {
      if (split) return undefined;
      first ??= part;
      last = part;
    } else if (!HARMLESS.test(name)) return undefined;
    else if (first) split ||= ONLY_HERE.test(name);
    else if (name === "cd") {
      if (part.expands || part.words.length !== 2) return undefined;
      directory = path.resolve(directory, part.words[1]!);
    }
  }
  if (!first || !last) return undefined;
  return {
    text: command.slice(first.start, last.end),
    start: first.start,
    end: last.end,
    directory,
  };
}

type Timings = Record<string, { ms: number; at: number }>;
const timingsPath = () => path.join(path.dirname(projectsFilePath()), "run-times.json");

function timings(): Timings {
  try {
    return JSON.parse(readFileSync(timingsPath(), "utf8")) as Timings;
  } catch {
    return {};
  }
}

const timingKey = (check: Check) =>
  `${sharedCheckout(check.directory)} ${check.text.replace(/\s*2>&1/g, "").replace(/\s+/g, " ")}`;

function lowDisk(directory: string): boolean {
  const { bavail, bsize } = statfsSync(directory);
  return bavail * bsize < LOW_DISK_BYTES;
}

const quote = (text: string) => `'${text.replaceAll("'", `'"'"'`)}'`;

function cliCommand(): string {
  const installed = (process.env.PATH ?? "")
    .split(path.delimiter)
    .some((directory) => directory && existsSync(path.join(directory, "gitterm")));
  return installed ? "gitterm" : "npx -y @gitterm/cli@latest";
}

/**
 * The same shell line with its checks going through `gitterm run`, when automatic sending is on and
 * they were slow here last time, or were never timed and the disk is nearly full.
 */
export function autoRun(command: string, cwd: string): string | undefined {
  if (!computerSettings().auto) return undefined;
  const check = findCheck(command, cwd);
  if (!check || !existsSync(check.directory) || !projectSettings(check.directory).sandbox)
    return undefined;
  const last = timings()[timingKey(check)];
  const slow =
    last && Date.now() - last.at < TIMING_MS ? last.ms >= SLOW_MS : lowDisk(check.directory);
  if (!slow) return undefined;
  return `${command.slice(0, check.start)}${cliCommand()} run --or-local -- ${quote(check.text)}${command.slice(check.end)}`;
}

/** Remembers how long a shell line took here, when it is one `autoRun` could send. */
export function recordRun(command: string, cwd: string, ms: number, succeeded: boolean) {
  if (!computerSettings().auto) return;
  // A quick failure, such as a full disk, says nothing about how long the work takes.
  if (!succeeded && ms < SLOW_MS) return;
  const check = findCheck(command, cwd);
  if (!check) return;
  const saved = { ...timings(), [timingKey(check)]: { ms: Math.round(ms), at: Date.now() } };
  const kept = Object.entries(saved)
    .sort(([, a], [, b]) => b.at - a.at)
    .slice(0, MAX_TIMINGS);
  mkdirSync(path.dirname(timingsPath()), { recursive: true });
  writeFileSync(timingsPath(), `${JSON.stringify(Object.fromEntries(kept), null, 2)}\n`);
}
