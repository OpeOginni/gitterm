#!/usr/bin/env bun
/**
 * Rehearses a cloud move on this machine: two real OpenCode servers (this computer and the
 * workspace), the plugin, a scripted model and a fake GitTerm API.
 *
 *   bun packages/opencode/scripts/rehearse.ts [scenario] [--source] [--no-tui] [--keep]
 *
 * Nothing is billed and no real login is read: every process gets its own HOME, a clean
 * environment, and a proxy that refuses and lists requests that leave this machine.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { renderUnicodeCompact } from "@opencode/util/qr";
import solid from "@opentui/solid/bun-plugin";

const SCENARIOS = {
  changes: "the model calls gitterm_cloud; uncommitted changes move too (default)",
  committed: "the same, leaving uncommitted changes here",
  clean: "the same, with nothing uncommitted",
  stay: 'the user picks "Stay here"',
  interrupted: "the turn is interrupted after the tool call",
  command: "/cloud instead of the tool",
  reconnect: "/cloud after a CLI move while the plugin was running",
};
const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    source: { type: "boolean", default: false },
    "no-tui": { type: "boolean", default: false },
    keep: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});
const scenario = positionals[0] ?? "changes";
if (flags.help || !(scenario in SCENARIOS)) {
  console.log(
    `Usage: bun packages/opencode/scripts/rehearse.ts [scenario] [--source] [--no-tui] [--keep]\n${Object.entries(
      SCENARIOS,
    )
      .map(([name, what]) => `  ${name.padEnd(12)} ${what}`)
      .join("\n")}`,
  );
  process.exit(flags.help ? 0 : 1);
}
const byTool = scenario !== "command";
const plugin = path.resolve(import.meta.dir, "..");
const packages = path.dirname(plugin);

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "gitterm-rehearsal-")));
const children: ChildProcess[] = [];
const stops: Array<() => void> = [];
const started = performance.now();
const log = (text: string) =>
  console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)}s  ${text}`);
let failures = 0;
const check = (name: string, ok: unknown, detail = "") => {
  if (!ok) failures++;
  log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(what: string, look: () => T | Promise<T>, ms = 60_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const found = await look();
    if (found) return found as NonNullable<T>;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

// Requests that try to leave this machine.
const outbound = new Set<string>();
const proxy = createServer((socket) => {
  socket.on("error", () => {});
  socket.once("data", (data) => {
    const [method, target = ""] = data.toString("latin1").split(" ");
    outbound.add(`${method} ${target.split("?")[0]}`);
    socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  });
});
await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
stops.push(() => proxy.close());
const proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;

function home(name: string) {
  const dir = path.join(root, name);
  mkdirSync(path.join(dir, "home"), { recursive: true });
  writeFileSync(
    path.join(dir, "home", ".gitconfig"),
    "[user]\n\tname = Rehearsal\n\temail = rehearsal@example.com\n[init]\n\tdefaultBranch = main\n",
  );
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    SHELL: "/bin/sh",
    LANG: "en_US.UTF-8",
    TERM: "xterm-256color",
    TMPDIR: tmpdir(),
    HOME: path.join(dir, "home"),
    XDG_CONFIG_HOME: path.join(dir, "home", ".config"),
    XDG_DATA_HOME: path.join(dir, "data"),
    XDG_STATE_HOME: path.join(dir, "state"),
    XDG_CACHE_HOME: path.join(dir, "cache"),
    GIT_CONFIG_NOSYSTEM: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_FREE_MODELS: "1",
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  };
  return { dir, env };
}
const here = home("local");
const there = home("cloud");
const git = (cwd: string, ...args: string[]) => {
  const run = spawnSync("git", args, { cwd, encoding: "utf8", env: here.env });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
};

/** A copy of the plugin's `dist`, or with --source a build of the working tree that leaves it alone. */
async function preparePlugin() {
  const out = path.join(root, "plugin");
  mkdirSync(out);
  writeFileSync(
    path.join(out, "package.json"),
    JSON.stringify({
      name: "@gitterm/opencode",
      version: "0.0.0-rehearsal",
      type: "module",
      exports: { ".": "./dist/index.js", "./tui": "./dist/tui.js" },
    }),
  );
  symlinkSync(path.join(plugin, "node_modules"), path.join(out, "node_modules"));
  if (!flags.source) {
    cpSync(path.join(plugin, "dist"), path.join(out, "dist"), { recursive: true });
    return out;
  }
  const fromSource: import("bun").BunPlugin = {
    name: "workspace-source",
    setup(build) {
      build.onResolve({ filter: /^@gitterm\/(move|sdk)(\/|$)/ }, ({ path: specifier }) => {
        const [, name, ...rest] = specifier.split("/");
        const base = path.join(packages, name!, "src", rest.join("/") || "index");
        const file = [`${base}.ts`, path.join(base, "index.ts")].find(existsSync);
        if (!file) throw new Error(`No source for ${specifier}`);
        return { path: file };
      });
    },
  };
  const shared = {
    outdir: path.join(out, "dist"),
    target: "bun" as const,
    format: "esm" as const,
  };
  await Bun.build({
    ...shared,
    entrypoints: [path.join(plugin, "src/index.ts")],
    external: ["zod", "@opencode/plugin", "@opencode/client", "@opencode/client/*"],
    plugins: [fromSource],
  });
  await Bun.build({
    ...shared,
    entrypoints: [path.join(plugin, "src/tui.tsx")],
    external: [
      "@opencode/plugin",
      "@opencode/plugin/*",
      "@opentui/core",
      "@opentui/solid",
      "solid-js",
      "solid-js/*",
    ],
    plugins: [fromSource, solid],
  });
  return out;
}

const SEEDED = "REHEARSAL: remember the word marmalade.";
const MOVE = "REHEARSAL: continue this session in the cloud.";
const WORK = "REHEARSAL: what happened?";
const WORK_REPLY = "Quince.";
const CLOSING = "Moving to the cloud now.";

type ModelCall = { side: string; tools: string[]; said: string; answer: string };
const modelCalls: ModelCall[] = [];
/** Set while the answer after the tool call is held back, for the user to interrupt. */
let holding = false;

/** OpenAI-compatible model whose answers follow from the last message. */
const model = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 120,
  async fetch(request) {
    const side = new URL(request.url).pathname.split("/")[1]!;
    if (request.method !== "POST") return Response.json({ object: "list", data: [] });
    const body = (await request.json()) as {
      messages: Array<{ role: string; content?: unknown }>;
      tools?: Array<{ function: { name: string } }>;
    };
    const tools = (body.tools ?? []).map((tool) => tool.function.name);
    const last = body.messages.at(-1)!;
    const said = JSON.stringify(last.content ?? "");
    const call =
      last.role === "user" && said.includes(MOVE)
        ? { name: "gitterm_cloud", arguments: "{}" }
        : undefined;
    const text = last.role === "tool" ? CLOSING : said.includes(WORK) ? WORK_REPLY : "Understood.";
    modelCalls.push({ side, tools, said, answer: call?.name ?? text });
    if (last.role === "tool" && scenario === "interrupted") {
      holding = true;
      await new Promise((resolve) => request.signal.addEventListener("abort", resolve));
    }
    const delta = call
      ? {
          tool_calls: [
            { index: 0, id: `call_${modelCalls.length}`, type: "function", function: call },
          ],
        }
      : { content: text };
    const chunk = (value: object, finish: string | null) =>
      `data: ${JSON.stringify({
        id: `chat_${modelCalls.length}`,
        object: "chat.completion.chunk",
        created: 1,
        model: "scripted",
        choices: [{ index: 0, delta: value, finish_reason: finish }],
      })}\n\n`;
    return new Response(
      chunk({ role: "assistant", ...delta }, null) +
        chunk({}, call ? "tool_calls" : "stop") +
        "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  },
});
stops.push(() => void model.stop(true));

type Server = { url: string; password: string; client: OpenCodeClient };
async function serve(
  side: "local" | "cloud",
  machine: typeof here,
  directory: string,
  config: object = {},
  port = 0,
): Promise<Server> {
  const dir = path.join(machine.env.XDG_CONFIG_HOME!, "opencode");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "opencode.json"),
    JSON.stringify({
      model: "rehearsal/scripted",
      providers: {
        rehearsal: {
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: `http://127.0.0.1:${model.port}/${side}/v1`, apiKey: "none" },
          models: { scripted: { limit: { context: 128000, output: 4096 } } },
        },
      },
      ...config,
    }),
  );
  const password = `rehearsal-${side}`;
  const logFile = path.join(machine.dir, "server.log");
  const output = openSync(logFile, "a");
  const child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: directory,
    env: { ...machine.env, OPENCODE_PASSWORD: password },
    stdio: ["ignore", output, output],
  });
  children.push(child);
  const url = await until(
    `the ${side} OpenCode server`,
    () => /listening on (http:\S+)/.exec(readFileSync(logFile, "utf8"))?.[1],
  );
  const client = OpenCode.make({
    baseUrl: url,
    headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` },
  });
  return { url, password, client };
}

const WORKSPACE = "ws-rehearsal";
const cloudDirectory = path.join(there.dir, "workspace");
let local: Server;
let cloud: Server | undefined;
let status: "running" | "paused" | "terminated" = "running";
const apiCalls: string[] = [];
const workspacesCreated = () =>
  apiCalls.filter((name) => name === "workspace.createWorkspace").length;

const workspace = () => ({
  id: WORKSPACE,
  name: "Rehearsal",
  status,
  repositoryUrl: null,
  repositoryBranch: null,
  domain: "127.0.0.1",
  subdomain: null,
  persistent: false,
  hostingType: "cloud",
  serverOnly: true,
  workspaceProfile: "standard",
  cloudProviderId: "fake",
  startedAt: null,
  pausedAt: null,
  terminatedAt: null,
  lastActiveAt: null,
  updatedAt: null,
});
const runtime = () => ({
  workspaceId: WORKSPACE,
  status,
  url: cloud!.url,
  password: cloud!.password,
  directory: cloudDirectory,
  repo: null,
  branch: null,
  baseCommit: null,
  checkoutRef: null,
  persistent: false,
  recoverable: true,
  providerKey: "e2b",
});
/** The GitTerm procedures a move uses. Any other one fails, by name. */
const procedures: Record<string, () => unknown> = {
  "agent.me": () => ({
    userId: "user-rehearsal",
    email: "rehearsal@example.com",
    name: "Rehearsal",
    plan: "free",
    authMethod: "token",
  }),
  "modelCredentials.listMyCredentials": () => ({ credentials: [] }),
  "workspace.getWorkspaceCatalog": () => ({
    providers: [
      { id: "fake", type: "e2b", name: "Fake", agentKeys: ["opencode"], isDefault: true },
    ],
  }),
  "workspace.createWorkspace": async () => {
    // As a workspace does: a fresh clone of origin, with its own OpenCode in it.
    git(root, "clone", "-q", path.join(root, "origin.git"), cloudDirectory);
    cloud = await serve("cloud", there, cloudDirectory);
    return { workspace: workspace(), runtime: runtime() };
  },
  "workspace.ensureRunning": () => ({ workspace: workspace(), runtime: runtime() }),
  "workspace.getRuntimeAccess": runtime,
  "workspace.getWorkspace": () => ({ workspace: workspace() }),
  "workspace.projectSnapshot": () => ({ available: false, existing: null }),
  "workspace.pauseWorkspace": () => {
    status = "paused";
    return { durationMinutes: 1 };
  },
  "workspace.deleteWorkspace": () => {
    status = "terminated";
    return { workspace: workspace(), cleanupInBackground: false };
  },
};
const api = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 120,
  async fetch(request) {
    const names = decodeURIComponent(new URL(request.url).pathname.slice("/trpc/".length));
    const results = await Promise.all(
      names.split(",").map(async (name) => {
        apiCalls.push(name);
        const failed = (message: string, code: string, httpStatus: number) => ({
          error: { message, code: -32600, data: { code, httpStatus, path: name } },
        });
        if (request.headers.get("authorization") !== "Bearer rehearsal-token")
          return failed("Wrong token", "UNAUTHORIZED", 401);
        const procedure = procedures[name];
        if (!procedure) return failed(`The fake has no ${name}`, "NOT_FOUND", 404);
        try {
          return { result: { data: await procedure() } };
        } catch (error) {
          return failed(String(error), "INTERNAL_SERVER_ERROR", 500);
        }
      }),
    );
    return Response.json(results, { status: results.some((r) => "error" in r) ? 207 : 200 });
  },
});
stops.push(() => void api.stop(true));

type Form = Awaited<ReturnType<OpenCodeClient["session"]["form"]["list"]>>[number];
const answered = new Set<string>();
/** Forms are told apart by their field keys, so their wording can change. */
async function question(sessionID: string, key: string): Promise<Form> {
  const form = await until(`the "${key}" question`, async () =>
    (await local.client.session.form.list({ sessionID })).find((item) => !answered.has(item.id)),
  );
  const keys = form.fields.map((field) => field.key);
  if (!keys.includes(key))
    throw new Error(`Expected the "${key}" question, got: ${JSON.stringify(form)}`);
  log(`question  "${form.title}" [${keys.join(", ")}]`);
  answered.add(form.id);
  return form;
}
const answer = (sessionID: string, form: Form, values: Record<string, string | boolean>) =>
  local.client.session.form.reply({ sessionID, formID: form.id, answer: values });

/** What was said, as comparable strings: not OpenCode's own records, ids or times. */
const conversation = async (client: OpenCodeClient, sessionID: string) =>
  (await client.session.export({ sessionID })).messages
    .filter((message) => message.type === "user" || message.type === "assistant")
    .map((message) =>
      JSON.stringify([
        message.type,
        "text" in message ? message.text : null,
        "content" in message ? message.content : null,
      ]),
    );
const rested = (client: OpenCodeClient, sessionID: string) =>
  client.experimental.session.wait({ sessionID });
async function turn(client: OpenCodeClient, sessionID: string, text: string) {
  await client.session.prompt({ sessionID, text });
  await rested(client, sessionID);
}

/** Each character of a compact QR code is two modules, one above the other; true is light. */
const LIGHT: Record<string, [boolean, boolean]> = {
  "█": [true, true],
  "▀": [true, false],
  "▄": [false, true],
};
const modules = (lines: string[][]) =>
  lines.flatMap((line) => {
    const pairs = line.map((character) => LIGHT[character] ?? [false, false]);
    return [pairs.map(([top]) => top), pairs.map(([, bottom]) => bottom)];
  });

/** The real terminal UI on a pseudo terminal, so the plugin's QR dialog really draws. */
function openTerminal(sessionID: string, directory: string) {
  let output = "";
  const decoder = new TextDecoder();
  const child = Bun.spawn(["opencode", "--server", local.url, "--session", sessionID], {
    cwd: directory,
    env: { ...here.env, OPENCODE_PASSWORD: local.password, COLORTERM: "truecolor" },
    terminal: {
      cols: 140,
      rows: 70,
      data: (_, data) => {
        output += decoder.decode(data, { stream: true });
      },
    },
  });
  stops.push(() => child.kill());
  /** The characters on screen now. The UI only redraws what changed, by moving the cursor. */
  const screen = () => {
    const rows = Array.from({ length: 70 }, () => Array<string>(140).fill(" "));
    let row = 0;
    let column = 0;
    const token =
      // eslint-disable-next-line no-control-regex
      /\x1b\[([0-9;?<>=]*)[ -/]*([@-~])|\x1b[\]P_][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[^[\]P_]|[^\x1b]/gu;
    for (const [text, args = "", final] of output.matchAll(token)) {
      if (final === "H") {
        const [y, x] = args.split(";").map(Number);
        row = (y || 1) - 1;
        column = (x || 1) - 1;
      } else if (final === "C") column += Number(args) || 1;
      else if (text === "\r") column = 0;
      else if (text === "\n") row++;
      else if (text >= " ") {
        if (rows[row]) rows[row]![column] = text;
        column++;
      }
    }
    return rows;
  };
  return {
    shows: (text: string) => screen().some((row) => row.join("").includes(text)),
    showsQr: (content: string) => {
      const drawn = modules(screen());
      // Without its light border, which may be of any width.
      const code = modules(
        renderUnicodeCompact(content, { border: 2 })
          .split("\n")
          .map((line) => [...line]),
      )
        .slice(2)
        .map((row) => row.slice(2, -2));
      const size = code[0]!.length;
      return drawn.some((line, y) =>
        line.some((_, x) =>
          code
            .slice(0, size)
            .every((row, dy) => row.every((light, dx) => drawn[y + dy]?.[x + dx] === light)),
        ),
      );
    },
    escape: () => child.terminal!.write("\x1b"),
  };
}

function makeRepo() {
  const repo = path.join(here.dir, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q");
  writeFileSync(path.join(repo, "notes.txt"), "pushed\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "pushed");
  git(root, "clone", "-q", "--bare", repo, "origin.git");
  git(repo, "remote", "add", "origin", path.join(root, "origin.git"));
  git(repo, "fetch", "-q");
  git(repo, "remote", "set-head", "origin", "main");
  git(repo, "remote", "set-url", "origin", "https://git.rehearsal.invalid/acme/demo.git");
  writeFileSync(path.join(repo, "local.txt"), "unpushed commit\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "unpushed");
  if (scenario !== "clean") writeFileSync(path.join(repo, "notes.txt"), "uncommitted\n");
  return repo;
}

async function main() {
  const pluginDir = await preparePlugin();
  const repo = makeRepo();
  // The plugin's settings name the port before the server has one.
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  const config = {
    plugins: [
      {
        package: pluginDir,
        options: {
          serverUrl: `http://127.0.0.1:${api.port}`,
          token: "rehearsal-token",
          localServerUrl: `http://127.0.0.1:${port}`,
          localServerPassword: "rehearsal-local",
          sandbox: false,
        },
      },
    ],
  };
  local = await serve("local", here, repo, config, port);
  const { client } = local;
  const location = { directory: repo };
  log(
    `${scenario}: plugin from ${flags.source ? "source" : "packages/opencode/dist"}, OpenCode ${(await client.server.info()).version}`,
  );
  await until("the plugin's commands", async () =>
    (await client.command.list({ location })).data.some((command) => command.name === "cloud"),
  );
  await until("the scripted model", async () =>
    (await client.model.list({ location })).data.some((item) => item.providerID === "rehearsal"),
  );
  const { id: sessionID } = await client.session.create({ location, title: "Rehearsal" });
  await turn(client, sessionID, SEEDED);
  check(
    "the model is offered gitterm_cloud",
    modelCalls.some((call) => call.tools.includes("gitterm_cloud")),
  );

  if (scenario === "interrupted") {
    await client.session.prompt({ sessionID, text: MOVE });
    await until("the tool call", () => holding);
    await client.session.interrupt({ sessionID });
    await rested(client, sessionID);
    const quiet = async () => {
      await sleep(2_000);
      return workspacesCreated() === 0 && !(await client.session.form.list({ sessionID })).length;
    };
    check("an interrupted turn asks nothing and moves nothing", await quiet());
    await turn(client, sessionID, WORK);
    check(
      "the session answers the next message",
      (await conversation(client, sessionID)).at(-1)!.includes(WORK_REPLY),
    );
    check("that turn does not pick the request up", await quiet());
    return;
  }

  const terminal = flags["no-tui"] ? undefined : openTerminal(sessionID, repo);
  if (terminal) await until("the terminal to open the session", () => terminal.shows(SEEDED));

  let commandError: unknown;
  const command = (name: string) =>
    client.session.command({ sessionID, name, text: "" }).catch((error: unknown) => {
      commandError = error;
    });
  if (scenario === "reconnect") {
    // Simulate the CLI: the workspace and move record exist, but no plugin hook ran.
    await procedures["workspace.createWorkspace"]!();
    const exported = await client.session.export({ sessionID });
    await cloud!.client.session.import({ ...exported, location: { directory: cloudDirectory } });
    const moves = path.join(here.env.HOME!, ".config", "gitterm", "moves");
    mkdirSync(moves, { recursive: true });
    writeFileSync(
      path.join(moves, `${WORKSPACE}.json`),
      JSON.stringify({
        agent: "opencode",
        root: repo,
        localRef: sessionID,
        cloudRef: sessionID,
        workspaceId: WORKSPACE,
        movedAt: new Date().toISOString(),
      }),
    );
    void command("cloud");
    const form = await question(sessionID, "gittermConnect");
    await answer(sessionID, form, { gittermConnect: true, done: true });
    await until(
      "the cloud sidebar after reconnect",
      async () =>
        terminal
          ? terminal.shows("• Idle in GitTerm")
          : Boolean((await client.session.get({ sessionID })).metadata?.gittermCloud),
      5000,
    );
    check("reconnect restores cloud status without another workspace", workspacesCreated() === 0);
    return;
  }
  if (byTool) await client.session.prompt({ sessionID, text: MOVE });
  else void command("cloud");

  await answer(sessionID, await question(sessionID, "models"), { models: "continue" });
  const consent = await question(sessionID, "changes");
  const offered = consent.fields.flatMap((field) =>
    field.type === "string" ? (field.options ?? []).map((option) => option.value) : [],
  );
  const wanted = [...(scenario === "clean" ? [] : ["yes"]), "no", ...(byTool ? ["cancel"] : [])];
  check("it offers the right choices", offered.join() === wanted.join(), offered.join("/"));
  check("no workspace exists before the answer", workspacesCreated() === 0);
  if (byTool)
    check(
      "it asks after the turn's closing answer",
      (await conversation(client, sessionID)).at(-1)!.includes(CLOSING),
    );
  const changes = { committed: "no", clean: "no", stay: "cancel" }[scenario] ?? "yes";
  await answer(sessionID, consent, { changes });
  if (scenario === "stay") {
    // Refused until the plugin has seen the answer.
    await until("the session to take messages", () =>
      turn(client, sessionID, WORK).then(
        () => true,
        () => false,
      ),
    );
    check(
      "the session carries on here",
      (await conversation(client, sessionID)).at(-1)!.includes(WORK_REPLY),
    );
    check("no workspace was created", workspacesCreated() === 0);
    return;
  }

  const connect = await question(sessionID, "gittermConnect");
  const { client: remote, url: cloudUrl } = cloud!;
  const link = connect.fields.flatMap((field) => ("url" in field ? [field.url] : []))[0]!;
  const code = decodeURIComponent(link.split("/auth/connect/")[1] ?? "");
  check("the form links to the workspace", link.startsWith(`${cloudUrl}/auth/connect/`));
  if (terminal) {
    const drawn = await until("the QR code", () => terminal.showsQr(link), 10_000).catch(
      () => false,
    );
    check("the terminal draws a QR code of that link", drawn);
  }
  const signIn = () =>
    OpenCode.make({ baseUrl: cloudUrl })
      .server.connect({ code })
      .then(
        () => true,
        () => false,
      );
  check("the pairing code works once", (await signIn()) && !(await signIn()));
  await rested(remote, sessionID);
  const before = await conversation(client, sessionID);
  const moved = await conversation(remote, sessionID);
  check(
    "the cloud has the whole local conversation, in order",
    before.length > 1 && before.every((message, index) => moved[index] === message),
    `${before.length} messages`,
  );
  if (byTool)
    check("the cloud agent waits for a message", !modelCalls.some((call) => call.side === "cloud"));
  const inCloud = (file: string) => path.join(cloudDirectory, file);
  const withChanges = scenario === "changes" || scenario === "command";
  check(
    withChanges ? "commits and uncommitted changes arrived" : "commits arrived, and only those",
    existsSync(inCloud("local.txt")) &&
      readFileSync(inCloud("notes.txt"), "utf8") === (withChanges ? "uncommitted\n" : "pushed\n"),
  );
  check("one workspace was created", workspacesCreated() === 1);

  await turn(remote, sessionID, WORK);
  writeFileSync(inCloud("cloud.txt"), "from the cloud\n");
  git(cloudDirectory, "add", "cloud.txt");
  git(cloudDirectory, "commit", "-qm", "cloud work");
  writeFileSync(inCloud("notes.txt"), "edited in the cloud\n");

  // Straight after closing the QR code, before the plugin has seen it close.
  if (terminal) {
    if (byTool)
      await until(
        "the cloud sidebar after the agent move",
        () => terminal.shows("• Continues in GitTerm") || terminal.shows("• Idle in GitTerm"),
      );
    terminal.escape();
    await until("Esc to close the QR code", async () =>
      (await client.session.form.list({ sessionID })).every((form) => form.id !== connect.id),
    );
  } else await answer(sessionID, connect, { gittermConnect: true, done: true });
  const returned = command("cloud-return");
  // A command that fails asks nothing: report its error instead of waiting for a question.
  const ask = (key: string) =>
    Promise.race([
      question(sessionID, key),
      returned.then(() => {
        throw commandError ?? new Error(`/cloud-return ended without the "${key}" question`);
      }),
    ]);
  await answer(sessionID, await ask("end"), { end: "yes" });
  if (scenario === "committed") await answer(sessionID, await ask("replace"), { replace: "yes" });
  await returned;
  if (commandError) throw commandError;
  await rested(client, sessionID);
  const back = (await conversation(client, sessionID)).join("\n");
  check(
    "the session has both sides of the conversation",
    [SEEDED, WORK, WORK_REPLY].every((text) => back.includes(text)),
  );
  check(
    "the cloud's commit and edit are here",
    git(repo, "log", "-1", "--format=%s") === "cloud work" &&
      readFileSync(path.join(repo, "notes.txt"), "utf8") === "edited in the cloud\n",
  );
  if (scenario === "committed")
    check(
      "the changes that stayed here are in a stash",
      git(repo, "stash", "show", "-p").includes("+uncommitted"),
    );
  check("the workspace was deleted, as answered", status === "terminated");
  const { metadata } = await client.session.get({ sessionID });
  check("the session is no longer marked as in the cloud", !metadata?.gittermCloud);
}

try {
  await main();
} catch (error) {
  failures++;
  log(`FAIL  ${error instanceof Error ? error.message : String(error)}`);
} finally {
  for (const stop of stops) stop();
  for (const child of children) child.kill("SIGTERM");
  await Promise.all(
    children.map((child) =>
      child.exitCode !== null || child.signalCode !== null
        ? undefined
        : Promise.race([new Promise((resolve) => child.once("exit", resolve)), sleep(5_000)]),
    ),
  );
  for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
  log(`GitTerm calls: ${[...new Set(apiCalls)].join(", ")}`);
  log(`blocked outbound requests: ${[...outbound].join(", ") || "none"}`);
  if (failures) {
    for (const call of modelCalls)
      log(`model ${call.side}: ${call.said.slice(-120)} -> ${call.answer}`);
    for (const machine of [here, there]) {
      const file = path.join(machine.dir, "server.log");
      if (existsSync(file)) console.log(`--- ${file}\n${readFileSync(file, "utf8").slice(-2_500)}`);
    }
  }
  if (flags.keep) log(`kept ${root}`);
  else rmSync(root, { recursive: true, force: true });
  log(failures ? `${failures} failed` : "all passed");
}
process.exit(failures ? 1 : 0);
