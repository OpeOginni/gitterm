import { afterAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { moveToCloud, returnFromCloud, type Cloud } from "../flows.js";
import { loadRecords } from "../records.js";
import { MOVED_ENTRY } from "./opencode-session.js";
import type { ExportedSession } from "./types.js";
import { opencodeAgent, opencodeMachine } from "./opencode.js";

test("only a user message after the move counts as local work", () => {
  const session = (types: string[]) =>
    ({ payload: { messages: types.map((type) => ({ type })) } }) as unknown as ExportedSession;
  expect(opencodeAgent.sentSince(session(["user", "assistant", "agent-switched"]), 2)).toBe(false);
  expect(opencodeAgent.sentSince(session(["user", "assistant", "user"]), 2)).toBe(true);
  expect(opencodeAgent.currentSession({ OPENCODE_SESSION_ID: "ses_1" })).toBe("ses_1");
});

describe("replacing a local session", () => {
  type Stored = { info: { id: string; title?: string }; messages: { type: string }[] };
  const said = (text: string, type = "user") => ({ type, text });
  const original: Stored = {
    info: { id: "ses_1", title: "Fix the build" },
    messages: [said("hi")],
  };
  const incoming = { info: { id: "ses_1" }, messages: [said("hi"), said("done", "assistant")] };
  /** A stand-in OpenCode whose imports fail as told: "throw", "short" (a message lost) or "ok". */
  const fake = (imports: Array<"throw" | "short" | "ok">) => {
    const sessions = new Map<string, Stored>([["ses_1", structuredClone(original)]]);
    const opencode = {
      session: {
        export: async ({ sessionID }: { sessionID: string }) => {
          const found = sessions.get(sessionID);
          if (!found) throw new Error("not found");
          return structuredClone(found);
        },
        fork: async ({ sessionID }: { sessionID: string }) => {
          const info = { ...sessions.get(sessionID)!.info, id: "ses_fork" };
          sessions.set("ses_fork", { ...structuredClone(sessions.get(sessionID)!), info });
          return info;
        },
        remove: async ({ sessionID }: { sessionID: string }) => {
          if (!sessions.delete(sessionID)) throw new Error("not found");
        },
        import: async (input: Stored) => {
          const how = imports.shift() ?? "ok";
          if (how === "throw") throw new Error("import failed");
          if (sessions.has(input.info.id)) throw new Error("exists");
          const messages = how === "short" ? input.messages.slice(0, -1) : input.messages;
          sessions.set(input.info.id, { info: input.info, messages });
          return { id: input.info.id };
        },
      },
    } as unknown as OpenCodeClient;
    const run = () =>
      opencodeAgent
        .session(opencodeMachine(opencode))
        .import({ payload: incoming, cwd: "/repo", ref: "ses_1" });
    return { sessions, run };
  };

  test("a whole import replaces it and leaves no copy", async () => {
    const { sessions, run } = fake(["ok"]);
    await run();
    expect(sessions.get("ses_1")?.messages).toHaveLength(2);
    expect([...sessions.keys()]).toEqual(["ses_1"]);
  });

  test("a failed import puts it back", async () => {
    const { sessions, run } = fake(["throw"]);
    await expect(run()).rejects.toThrow("import failed");
    expect(sessions.get("ses_1")).toMatchObject(original);
    expect([...sessions.keys()]).toEqual(["ses_1"]);
  });

  test("an import that comes back short counts as failed", async () => {
    const { sessions, run } = fake(["short"]);
    await expect(run()).rejects.toThrow("did not import the whole conversation");
    expect(sessions.get("ses_1")).toMatchObject(original);
  });

  test("a put-back that comes back short keeps the copy too", async () => {
    const { sessions, run } = fake(["throw", "short"]);
    await expect(run()).rejects.toThrow('kept as ses_fork ("Fix the build")');
    expect(sessions.get("ses_fork")?.messages).toEqual(original.messages);
  });

  test("when it can't be put back, its copy stays and the error names it", async () => {
    const { sessions, run } = fake(["throw", "throw"]);
    await expect(run()).rejects.toThrow('kept as ses_fork ("Fix the build")');
    expect(sessions.get("ses_fork")?.messages).toEqual(original.messages);
  });
});

/**
 * Two real OpenCode servers, with their own data folders, stand for this machine and a
 * workspace. The workspace is reached only through its OpenCode server: files and commands go
 * through OpenCode's file and shell APIs, as on a provider without GitTerm's command endpoint.
 * Opt in, with `opencode` installed: GITTERM_OPENCODE_TESTS=1. No model is called.
 */
const withOpencode =
  process.env.GITTERM_OPENCODE_TESTS === "1" && spawnSync("opencode", ["--version"]).status === 0;
const root = realpathSync(mkdtempSync(path.join(tmpdir(), "gitterm-opencode-")));
const servers: ChildProcess[] = [];
afterAll(() => {
  for (const server of servers) server.kill("SIGTERM");
  rmSync(root, { recursive: true, force: true });
});

async function serve(name: string, port: number) {
  const dir = path.join(root, name);
  mkdirSync(path.join(dir, "repo"), { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: path.join(dir, "repo") });
  const password = `pw-${name}`;
  servers.push(
    spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: path.join(dir, "repo"),
      env: {
        ...process.env,
        OPENCODE_PASSWORD: password,
        XDG_DATA_HOME: path.join(dir, "data"),
        XDG_STATE_HOME: path.join(dir, "state"),
        XDG_CONFIG_HOME: path.join(dir, "config"),
        XDG_CACHE_HOME: path.join(dir, "cache"),
      },
      stdio: "ignore",
    }),
  );
  const url = `http://127.0.0.1:${port}`;
  const client = OpenCode.make({
    baseUrl: url,
    headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` },
  });
  for (let i = 0; i < 60; i++) {
    if (
      await client.server.info().then(
        () => true,
        () => false,
      )
    )
      break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return { client, url, password, repo: path.join(dir, "repo") };
}

test.skipIf(!withOpencode)(
  "an OpenCode session moves into a workspace reached only through its OpenCode server",
  async () => {
    const local = await serve("local", 47941);
    const cloud = await serve("cloud", 47942);
    const session = await local.client.session.create({
      location: { directory: local.repo },
      title: "fig test",
    });

    const here = opencodeAgent.session(opencodeMachine(local.client));
    expect((await here.info()).version).toMatch(/\d+\.\d+\.\d+/);
    const exported = await here.export({ ref: session.id });
    expect(exported).toMatchObject({ ref: session.id, cwd: local.repo, title: "fig test" });

    const remote = opencodeAgent.remote!({
      url: cloud.url,
      directory: cloud.repo,
      password: cloud.password,
    });
    // GitTerm's checkout transfer works through OpenCode alone.
    const stage = path.join(cloud.repo, ".gitterm-handoff-abc");
    mkdirSync(stage, { mode: 0o700 });
    const file = path.join(stage, "snapshot.bin");
    writeFileSync(file, "", { mode: 0o600 });
    const data = randomBytes(1024 * 1024);
    await remote.writeFile(file, data);
    expect(readFileSync(file).equals(data)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    await remote.writeFile(path.join(cloud.repo, "probe.bin"), Buffer.from("through opencode"));
    expect((await remote.readFile(path.join(cloud.repo, "probe.bin"))).toString()).toBe(
      "through opencode",
    );
    expect(
      await remote.script(cloud.repo, "process.stdout.write(process.argv[1]); process.exit(3)", [
        "a b",
      ]),
    ).toEqual({ exit: 3, stdout: "a b" });

    const there = opencodeAgent.session(remote);
    const imported = await there.import({ payload: exported.payload, cwd: cloud.repo });
    expect(imported.ref).toBe(session.id);
    expect((await there.export({ ref: imported.ref })).cwd).toBe(cloud.repo);
    expect((await there.status({ ref: imported.ref })).busy).toBe(false);
  },
  180_000,
);

test.skipIf(!withOpencode)(
  "a session's revision rises with a message queued for later, which its export doesn't show",
  async () => {
    const server = await serve("revision", 47945);
    const session = await server.client.session.create({
      location: { directory: server.repo },
      title: "revision",
    });
    const ops = opencodeAgent.session(opencodeMachine(server.client));
    const before = await ops.revision!({ ref: session.id });
    const exported = await ops.export({ ref: session.id });
    expect(await ops.revision!({ ref: session.id })).toBe(before);

    await server.client.session.prompt({ sessionID: session.id, text: "later", resume: false });
    expect((await ops.export({ ref: session.id, allowBusy: true })).mark).toBe(exported.mark);
    expect(await ops.revision!({ ref: session.id })).toBeGreaterThan(before);
  },
  120_000,
);

/** Counts the turns that start on a server from now on. */
async function countTurns(client: OpenCodeClient, signal: AbortSignal) {
  const turns = { started: 0 };
  const stream = client.event.subscribe({ types: ["session.execution.started"], signal });
  const events = stream[Symbol.asyncIterator]();
  // The server's first event says the subscription is open.
  await events.next();
  void (async () => {
    while (!(await events.next()).done) turns.started++;
  })().catch(() => {});
  return turns;
}

test.skipIf(!withOpencode).each([
  { name: "starting there", waitForPrompt: undefined, ports: [47943, 47944] as const },
  { name: "waiting for a prompt there", waitForPrompt: true, ports: [47946, 47947] as const },
])(
  "a session goes to a workspace, $name, and comes back with what was done there",
  async ({ waitForPrompt, ports }) => {
    const local = await serve(`from-${ports[0]}`, ports[0]);
    const cloud = await serve(`to-${ports[1]}`, ports[1]);
    const listening = new AbortController();
    const home = process.env.HOME;
    process.env.HOME = path.join(root, `home-${ports[0]}`);
    const git = (cwd: string, ...args: string[]) =>
      spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", ...args], {
        cwd,
        encoding: "utf8",
      }).stdout.trim();
    try {
      writeFileSync(path.join(local.repo, "a.txt"), "one\n");
      git(local.repo, "add", ".");
      git(local.repo, "commit", "-qm", "one");
      writeFileSync(path.join(local.repo, "a.txt"), "uncommitted\n");
      const session = await local.client.session.create({
        location: { directory: local.repo },
        title: "round trip",
      });
      const ends: string[] = [];
      // GitTerm, with a workspace that is the second OpenCode server.
      const gitterm: Cloud = {
        create: async () => "ws-1",
        ready: async () => ({
          url: cloud.url,
          directory: cloud.repo,
          password: cloud.password,
          canExec: false,
        }),
        machine: () => {
          throw new Error("The move should go through OpenCode.");
        },
        end: async (_id, how) => {
          ends.push(how);
        },
        gone: async () => false,
      };
      const deps = {
        cloud: gitterm,
        local: opencodeMachine(local.client),
        agent: opencodeAgent,
        progress: () => {},
      };
      const there = opencodeAgent.session(
        opencodeAgent.remote!({ ...cloud, directory: cloud.repo }),
      );
      // By default the notice starts a turn, which waits for a model the test has none of: stop it.
      const atRest = () => there.stop!({ ref: session.id });

      const turns = await countTurns(cloud.client, listening.signal);
      const moved = await moveToCloud(deps, {
        ref: session.id,
        changes: true,
        fromSession: false,
        waitForPrompt,
      });
      expect(moved.workspaceId).toBe("ws-1");
      expect(readFileSync(path.join(cloud.repo, "a.txt"), "utf8")).toBe("uncommitted\n");
      expect(git(cloud.repo, "log", "--format=%s")).toBe("one");
      const ran = await atRest();
      expect(ran).toBe(!waitForPrompt);
      expect(turns.started > 0).toBe(!waitForPrompt);
      const entries = await cloud.client.experimental.session.instructions.entry.list({
        sessionID: session.id,
      });
      const entry = entries.find((item) => item.key === MOVED_ENTRY);
      expect(entry?.value).toContain(`The working directory is now ${cloud.repo}.`);
      if (waitForPrompt) {
        expect(await there.status({ ref: session.id })).toEqual({ busy: false });
        // The only input is the notice, which rides along with the user's first prompt.
        const inbox = await cloud.client.session.inbox.list({ sessionID: session.id });
        expect(inbox).toHaveLength(1);
        expect(inbox[0]).toMatchObject({
          type: "synthetic",
          payload: { metadata: { source: "gitterm" } },
        });
        expect(JSON.stringify([entries, inbox])).not.toContain("Continue the task");
        await cloud.client.session.prompt({ sessionID: session.id, text: "from my phone" });
        await atRest();
        const { payload } = await there.export({ ref: session.id });
        const messages = payload.messages as Array<{ type: string; text?: string }>;
        expect(messages.slice(0, 2)).toMatchObject([
          { type: "synthetic", text: expect.stringContaining("<session-moved") },
          { type: "user", text: "from my phone" },
        ]);
      }

      // Work done in the cloud.
      writeFileSync(path.join(cloud.repo, "b.txt"), "from the cloud\n");
      git(cloud.repo, "add", ".");
      git(cloud.repo, "commit", "-qm", "two");

      const [record] = await loadRecords();
      await returnFromCloud(deps, record!, { force: false, end: "delete" });
      expect(readFileSync(path.join(local.repo, "b.txt"), "utf8")).toBe("from the cloud\n");
      expect(git(local.repo, "log", "--format=%s")).toBe("two\none");
      expect(ends).toEqual(["delete"]);
      expect((await loadRecords())[0]?.returnedAt).toBeString();
    } finally {
      listening.abort();
      process.env.HOME = home;
    }
  },
  240_000,
);
