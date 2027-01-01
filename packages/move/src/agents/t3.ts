import { execFile } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { agentScript } from "../script.js";
import type { Machine } from "../machine.js";
import { openPipe, PIPE_PORT, RELAY_PORT, RELAY_SOURCE, relayToken } from "./t3-pipe.js";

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
    const created = JSON.parse(t3("auth", "pairing", "create", "--json", "--ttl", "10m", "--label", "gitterm", ...input.scopes.flatMap((scope) => ["--scope", scope])));
    return { pairingCode: created.credential, projectId: await projectFor(input.cwd) };
  },
  /** The machines linked here, and whether each answers now. */
  async links() {
    return { links: JSON.parse(t3("environment", "list", "--json")) };
  },
  /** Links the machine that ran gitterm here, first unlinking input.replace (stale links). */
  async linkBack() {
    for (const id of input.replace) t3("environment", "unlink", id);
    t3("environment", "link", input.url, "--pairing-code", input.pairingCode, "--access", input.access);
    return {};
  },
  /** Forgets a linked machine here; T3 also ends this workspace's session there if it answers. */
  async unlink() {
    try { t3("environment", "unlink", input.id); }
    catch (error) { fail(String(error.stderr || error.message).trim().split("\n").pop()); }
    return {};
  },
  /** Starts the relay of "gitterm t3 return" (see t3-pipe.ts), which opens its own port. */
  async relay() {
    const file = "/tmp/gitterm-t3-relay.js";
    fs.writeFileSync(file, input.source, { mode: 0o600 });
    const child = cp.spawn(process.execPath, [file, input.token], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const line = await new Promise((resolve) => {
      let out = "";
      child.stdout.on("data", (chunk) => { out += chunk; if (out.includes("\n")) resolve(out.split("\n")[0]); });
      child.on("exit", () => resolve(out.split("\n")[0] || "error the relay stopped"));
    });
    child.stdout.destroy();
    child.unref();
    if (!line.startsWith("ready ")) fail("Could not start the way back in the workspace: " + line.replace(/^error /, ""));
    return { url: line.slice("ready ".length), pid: child.pid };
  },
  /** Stops the relay, which closes its port as it goes, and says whether the port is still open. */
  async stopRelay() {
    // Only if that process is still this relay: its command line holds the token.
    const ours = () => { try { return fs.readFileSync("/proc/" + input.pid + "/cmdline", "utf8").includes(input.token); } catch { return false; } };
    if (ours()) process.kill(input.pid, "SIGTERM");
    for (let i = 0; i < 140 && ours(); i++) await new Promise((resolve) => setTimeout(resolve, 500));
    let ports;
    try { ports = JSON.parse(cp.execFileSync("gitterm", ["ports", "list", "--json"], { encoding: "utf8", timeout: 60000, stdio: ["ignore", "pipe", "ignore"] })); }
    catch { fail("Could not check whether port " + input.port + " is closed."); }
    return { portOpen: ports.some((port) => port.port === input.port) };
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

/** What a pairing code for `access` lets the linking machine do. */
function pairingScopes(access: string) {
  if (access === "read-only") return ["orchestration:read"];
  if (access === "full-access")
    return [
      "orchestration:read",
      "orchestration:operate",
      "settings:write",
      "source-control:write",
    ];
  return ["orchestration:read", "orchestration:operate"];
}

async function linkedEnvironments() {
  return JSON.parse(await t3(["environment", "list", "--json"])) as Array<{
    environmentId: string;
    label: string;
    urls: string[];
  }>;
}

function address(value: string) {
  const parsed = new URL(value);
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

async function linkedAt(url: string) {
  const target = address(url);
  return (await linkedEnvironments()).find((environment) =>
    environment.urls.some((item) => URL.canParse(item) && address(item) === target),
  );
}

function linkFile(workspaceId: string) {
  return path.join(
    homedir(),
    ".config",
    "gitterm",
    "t3-links",
    `${encodeURIComponent(workspaceId)}.id`,
  );
}

/**
 * A workspace linked to this machine's T3 Code: its agents can hand it tasks with
 * `delegate_task`, and a thread can move there with T3 Code's "Continue on another machine".
 */
export async function pairEnvironment(
  remote: Machine,
  input: { workspaceId: string; url: string; cwd: string; access: string; name?: string },
) {
  const file = linkFile(input.workspaceId);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const paired = await remote.agent<{ pairingCode: string; projectId: string }>(T3_SCRIPT, "pair", {
    scopes: pairingScopes(input.access),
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
  try {
    await writeFile(file, linked.environmentId, { mode: 0o600 });
  } catch (error) {
    await t3(["environment", "unlink", linked.environmentId]);
    throw error;
  }
  return {
    environmentId: linked.environmentId,
    /** The machine's name in T3 Code's "Continue on another machine". */
    environmentName: linked.label,
    projectId: paired.projectId,
  };
}

/**
 * What a workspace may do on this machine: the lowest level at which T3's move still works
 * (it imports the thread, so not read-only; checked with T3 0.1.17).
 */
const RETURN_ACCESS = "approval-required";

/** This machine's T3 Code server. */
function localServer(): URL {
  const runtime = JSON.parse(
    readFileSync(path.join(t3BaseDir(), "userdata", "server-runtime.json"), "utf8"),
  ) as { origin?: string };
  if (!runtime.origin)
    throw new Error("T3 Code is not running on this machine. Open it, then try again.");
  return new URL(runtime.origin);
}

/** Where the workspace reaches this machine during a return: the relay (see t3-pipe.ts). */
const RELAY_ADDRESS = `http://127.0.0.1:${PIPE_PORT}`;

/**
 * Lets `remote` move threads back to this machine's T3 Code with T3's "Continue on another
 * machine". If the workspace already links this machine some other way (Tailscale, LAN, a
 * route the user set up), that link is used as it is. Otherwise a relay in the workspace
 * carries a link made for this return until `close`, which removes it again. Not over T3
 * Connect: that would count against the user's T3 Connect machines. `closed` settles if the
 * relay drops.
 */
export async function openReturn(remote: Machine, input: { label?: string } = {}) {
  const target = localServer();
  const here = (await fetch(`${target.origin}/.well-known/t3/environment`).then((response) =>
    response.json(),
  )) as { environmentId: string; label: string };
  const { links } = await remote.agent<{
    links: Array<{ environmentId: string; urls: string[]; status?: string }>;
  }>(T3_SCRIPT, "links");
  const relayOrigin = new URL(RELAY_ADDRESS).origin;
  // GitTerm's own only if every address is the relay's: T3 keeps several per link.
  const atRelay = (link: { urls: string[] }) =>
    link.urls.length > 0 &&
    link.urls.every((item) => URL.canParse(item) && new URL(item).origin === relayOrigin);
  const existing = links.find(
    (link) => link.environmentId === here.environmentId && !atRelay(link),
  );
  if (existing) {
    if (existing.status !== "reachable")
      throw new Error(
        `The workspace already links ${here.label} at ${existing.urls.join(", ")}, but can't reach it now. Fix that route, or remove that link in T3 Code on the workspace, then try again.`,
      );
    return {
      name: here.label,
      existing: true,
      closed: new Promise<void>(() => {}),
      close: async () => {},
    };
  }

  const token = relayToken();
  const relay = await remote.agent<{ url: string; pid: number }>(T3_SCRIPT, "relay", {
    source: RELAY_SOURCE,
    token,
  });
  // The relay closes its public port as it stops, and stops by itself once this machine is gone.
  const stopRelay = async () => {
    const { portOpen } = await remote.agent<{ portOpen: boolean }>(T3_SCRIPT, "stopRelay", {
      pid: relay.pid,
      token,
      port: RELAY_PORT,
    });
    if (portOpen)
      throw new Error(
        `The workspace's port ${RELAY_PORT} is still open. Close it in the dashboard, or with \`gitterm ports close ${RELAY_PORT}\` in the workspace.`,
      );
  };
  let pipe: Awaited<ReturnType<typeof openPipe>>;
  try {
    pipe = await openPipe(relay.url, token, target);
  } catch (error) {
    await stopRelay().catch(() => {});
    throw error;
  }
  let linked = false;
  /**
   * Removes the link this return made while the pipe still reaches this machine, so T3 ends
   * the workspace's session here too, then stops the relay. Reports what it could not undo.
   */
  const close = async () => {
    const problems: string[] = [];
    if (linked)
      await remote
        .agent(T3_SCRIPT, "unlink", { id: here.environmentId })
        .catch((error: Error) =>
          problems.push(
            `Could not unlink ${here.label} in the workspace (${error.message}), so it may still have access here. Revoke it in T3 Code under Settings → Sharing & access.`,
          ),
        );
    pipe.close();
    await stopRelay().catch((error: Error) => problems.push(error.message));
    if (problems.length) throw new Error(problems.join("\n"));
  };
  try {
    const created = JSON.parse(
      await t3([
        "auth",
        "pairing",
        "create",
        "--json",
        "--ttl",
        "10m",
        "--label",
        input.label ?? "gitterm",
        ...pairingScopes(RETURN_ACCESS).flatMap((scope) => ["--scope", scope]),
      ]),
    ) as { credential: string };
    // Links left at the relay's address (an earlier return that did not close) are GitTerm's own.
    await remote.agent(T3_SCRIPT, "linkBack", {
      url: RELAY_ADDRESS,
      pairingCode: created.credential,
      access: RETURN_ACCESS,
      replace: links.filter(atRelay).map((link) => link.environmentId),
    });
    linked = true;
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
  return { name: here.label, existing: false, closed: pipe.closed, close };
}

export async function unpairEnvironment(workspaceId: string, legacyUrl: () => Promise<string>) {
  const file = linkFile(workspaceId);
  const saved = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  const id = saved ?? (await linkedAt(await legacyUrl()))?.environmentId;
  if (!id) return;
  await t3(["environment", "unlink", id]);
  if ((await linkedEnvironments()).some((link) => link.environmentId === id))
    throw new Error(`T3 Code still lists environment ${id}.`);
  await rm(file, { force: true });
}
