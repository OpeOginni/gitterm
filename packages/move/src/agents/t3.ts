import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { agentScript } from "../script.js";
import type { Machine } from "../machine.js";

/**
 * Links a GitTerm workspace running T3 Code to this machine's T3 Code. Moving a thread between
 * them is T3 Code's own "Continue on another machine"; GitTerm only provides the machine.
 *
 * The script runs in the workspace and talks to T3 only through its own CLI and HTTP API:
 * a pairing code, and a short-lived token to find or add the checkout's project.
 */
const T3_SCRIPT = agentScript(String.raw`
const base = process.env.T3CODE_HOME || path.join(home, ".t3");

function findT3() {
  const candidates = [process.env.T3CODE_CLI_PATH];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) if (dir) candidates.push(path.join(dir, "t3"));
  candidates.push(path.join(home, ".t3", "bin", "t3"), path.join(home, ".local", "bin", "t3"));
  for (const candidate of candidates) {
    try { if (candidate && fs.statSync(candidate).isFile()) { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } } catch {}
  }
  fail("T3 Code's t3 command was not found. Install T3 Code, or set T3CODE_CLI_PATH.");
}
const t3bin = findT3();
const t3 = (...args) => cp.execFileSync(t3bin, [...args, "--base-dir", base], { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"], timeout: 120000 });

function server() {
  let runtime;
  try { runtime = JSON.parse(fs.readFileSync(path.join(base, "userdata", "server-runtime.json"), "utf8")); } catch {}
  if (!runtime || !runtime.origin) fail("No T3 Code server is running for " + base + ".");
  return runtime.origin;
}
let session;
async function get(pathname) {
  session = session || t3("auth", "session", "issue", "--scope", "orchestration:read", "--ttl", "10m", "--label", "gitterm", "--token-only").trim();
  const response = await fetch(server() + pathname, { headers: { authorization: "Bearer " + session, "x-t3-orchestration-protocol": "2" } });
  if (!response.ok) fail("T3 GET " + pathname + ": HTTP " + response.status);
  return response.json();
}

// "t3 project add" prints no JSON, so the project id is read back from the API.
async function projectFor(cwd) {
  const find = async () => ((await get("/api/orchestration/shell")).projects || [])
    .find((project) => !project.archivedAt && real(project.workspaceRoot) === real(cwd));
  const found = await find();
  if (found) return found.id;
  t3("project", "add", cwd);
  const added = await find();
  if (!added) fail("T3 Code did not create a project for " + cwd + ".");
  return added.id;
}

const ops = {
  /**
   * A one-time pairing code for this server and the project for a checkout, for linking it.
   * Without a clone (no remote), an empty repository: T3's move brings the whole history.
   */
  async pair() {
    if (!fs.existsSync(path.join(input.cwd, ".git"))) cp.execFileSync("git", ["init", "-q", input.cwd]);
    // The name T3 shows for this machine in "Continue on another machine". T3 before 0.1.17
    // cannot rename it; then it keeps the machine's host name.
    if (input.name) try { t3("environment", "name", input.name); } catch {}
    const scopes = input.access === "read-only" ? ["orchestration:read"]
      : input.access === "full-access" ? ["orchestration:read", "orchestration:operate", "settings:write", "source-control:write"]
      : ["orchestration:read", "orchestration:operate"];
    const created = JSON.parse(t3("auth", "pairing", "create", "--json", "--ttl", "10m", "--label", "gitterm", ...scopes.flatMap((scope) => ["--scope", scope])));
    return { pairingCode: created.credential, projectId: await projectFor(input.cwd) };
  },
};

`);

/** This machine's T3 Code: its data directory and CLI, as the T3 script finds them. */
function t3BaseDir(): string {
  return process.env.T3CODE_HOME || path.join(homedir(), ".t3");
}

/** This machine's `t3` command; throws when T3 Code is not installed. */
export function t3Binary(): string {
  const candidates = [process.env.T3CODE_CLI_PATH];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter))
    if (dir) candidates.push(path.join(dir, "t3"));
  candidates.push(path.join(homedir(), ".t3", "bin", "t3"));
  for (const candidate of candidates) {
    try {
      if (candidate && statSync(candidate).isFile()) {
        accessSync(candidate, constants.X_OK);
        return candidate;
      }
    } catch {
      /* Not this one. */
    }
  }
  throw new Error("T3 Code's t3 command was not found. Install T3 Code, or set T3CODE_CLI_PATH.");
}

function t3(args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(
      t3Binary(),
      [...args, "--base-dir", t3BaseDir()],
      { encoding: "utf8", timeout: 180_000, maxBuffer: 16 << 20 },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        const detail = `${stderr}\n${stdout}`
          .split("\n")
          .find((line) => /error/i.test(line) && !/electron|CompileAndCall/.test(line));
        reject(
          new Error(`t3 ${args.slice(0, 2).join(" ")} failed${detail ? `: ${detail.trim()}` : ""}`),
        );
      },
    ),
  );
}

/** The environment linked here at url's origin, if any. */
async function linkedAt(url: string) {
  const origin = new URL(url).origin;
  const linked = JSON.parse(await t3(["environment", "list", "--json"])) as Array<{
    environmentId: string;
    label: string;
    urls: string[];
  }>;
  return linked.find((environment) =>
    environment.urls.some((item) => URL.canParse(item) && new URL(item).origin === origin),
  );
}

/**
 * A workspace linked to this machine's T3 Code: its agents can hand it tasks with
 * `delegate_task`, and a thread can move there with T3 Code's "Continue on another machine".
 */
export async function pairEnvironment(
  remote: Machine,
  input: { url: string; cwd: string; access: string; name?: string },
) {
  const paired = await remote.agent<{ pairingCode: string; projectId: string }>(T3_SCRIPT, "pair", {
    access: input.access,
    cwd: input.cwd,
    name: input.name,
  });
  await t3([
    "environment",
    "link",
    input.url,
    "--pairing-code",
    paired.pairingCode,
    "--access",
    input.access,
  ]);
  const linked = await linkedAt(input.url);
  if (!linked) throw new Error(`Linked ${input.url}, but T3 Code does not list it`);
  return {
    environmentId: linked.environmentId,
    /** The machine's name in T3 Code's "Continue on another machine". */
    environmentName: linked.label,
    projectId: paired.projectId,
  };
}

/** Unlinks the environment at url from this machine's T3 Code, if it is linked. */
export async function unpairEnvironment(url: string) {
  const linked = await linkedAt(url).catch(() => undefined);
  if (linked) await t3(["environment", "unlink", linked.environmentId]);
}
