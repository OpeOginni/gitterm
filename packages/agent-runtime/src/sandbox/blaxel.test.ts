import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { SandboxInstance } from "@blaxel/core";
import { createBlaxelSandboxTransport } from "./blaxel";

const EXPIRES = "gitterm_expires_at";
const calls: string[] = [];
let live: { status: string; labels: Record<string, string> };
let exec: () => Promise<object>;
let spies: { mockRestore(): void }[] = [];
let transport = makeTransport();

function makeTransport() {
  return createBlaxelSandboxTransport({ apiKey: "k", workspace: "w", region: "us-pdx-1" });
}

/** A handle as the SDK returns it: what it says does not change after the read. */
const handle = (name: string, status = live.status) => ({
  status,
  metadata: { name, labels: { ...live.labels } },
  process: {
    exec: async ({ command }: { command: string }) => {
      calls.push(`exec ${command}`);
      return exec();
    },
    wait: async () => {
      calls.push("wait");
      throw { status: 404, code: "NOT_FOUND" };
    },
  },
  fs: {
    writeBinary: async (path: string) => void calls.push(`write ${path}`),
    readBinary: async (path: string) => {
      calls.push(`read ${path}`);
      return new Blob(["x"]);
    },
  },
  previews: {
    createIfNotExists: async ({ port }: { port: number }) => {
      calls.push(`preview ${port}`);
      return { url: "https://p.example", tokens: { create: async () => ({ value: "tok" }) } };
    },
  },
});

let createdStatus: string;
beforeEach(() => {
  calls.length = 0;
  createdStatus = "DEPLOYED";
  live = { status: "DEPLOYED", labels: {} };
  exec = async () => ({ status: "completed", exitCode: 0, stdout: "out", stderr: "" });
  transport = makeTransport();
  spies = [
    spyOn(SandboxInstance, "create").mockImplementation((async (input: {
      name: string;
      labels: Record<string, string>;
    }) => {
      calls.push("create");
      live.labels = input.labels;
      return handle(input.name, createdStatus);
    }) as never),
    spyOn(SandboxInstance, "get").mockImplementation((async (name: string) => {
      calls.push("get");
      if (live.status === "GONE") throw { status: 404, code: "SANDBOX_NOT_FOUND" };
      return handle(name);
    }) as never),
    spyOn(SandboxInstance, "delete").mockImplementation((async () => {
      calls.push("delete");
    }) as never),
    spyOn(SandboxInstance, "updateMetadata").mockImplementation((async (
      _name: string,
      { labels }: { labels: Record<string, string> },
    ) => {
      calls.push("label");
      live.labels = labels;
    }) as never),
  ];
});
afterEach(() => {
  setSystemTime();
  for (const spy of spies) spy.mockRestore();
});
const take = () => calls.splice(0);
const TRUE = "exec bash -c 'true'";

test("create and the work after it never read the sandbox", async () => {
  const created = await transport.create({ labels: { a: "b" }, timeoutMs: 600_000 });
  expect(created).toMatchObject({ state: "running", labels: { a: "b" } });
  expect(created.expiresAt).toBe(live.labels[EXPIRES]!);
  await transport.writeFile(created.id, "/f", new Uint8Array());
  expect(await transport.preview(created.id, 3000)).toEqual({
    url: "https://p.example",
    headers: { "X-Blaxel-Preview-Token": "tok" },
  });
  expect(take()).toEqual(["create", TRUE, "write /f", "preview 3000"]);
});

test("create reads the sandbox once when its answer is not deployed yet", async () => {
  createdStatus = "DEPLOYING";
  const created = await transport.create({ labels: {}, timeoutMs: 600_000 });
  expect(created.state).toBe("running");
  expect(take()).toEqual(["create", TRUE, "get"]);
});

test("a sandbox that cannot run a command is deleted", async () => {
  exec = async () => ({ status: "failed", exitCode: 1 });
  await expect(transport.create({ labels: {}, timeoutMs: 600_000 })).rejects.toMatchObject({
    code: "provider",
  });
  expect(take()).toEqual(["create", TRUE, "delete"]);
});

test("the sandbox is read again after a minute and after a delete", async () => {
  await transport.run("sbx", "true");
  await transport.readFile("sbx", "/f");
  expect(take()).toEqual(["get", TRUE, "read /f"]);
  setSystemTime(new Date(Date.now() + 61_000));
  await transport.run("sbx", "true");
  expect(take()).toEqual(["get", TRUE]);
  await transport.destroy("sbx");
  live.status = "GONE";
  take();
  await expect(transport.run("sbx", "true")).rejects.toMatchObject({ code: "not_found" });
  expect(take()).toEqual(["get"]);
});

test("a paused sandbox gets no command, which would wake it, until it is resumed", async () => {
  await transport.run("sbx", "true");
  live.labels = { gitterm_paused: "true" };
  // Reading that another process paused it is enough.
  expect((await transport.info("sbx")).state).toBe("paused");
  take();
  await expect(transport.run("sbx", "true")).rejects.toMatchObject({ code: "not_found" });
  expect(take()).toEqual(["get"]);
  await transport.resume("sbx");
  expect(take()).toEqual(["get", "label", "get", TRUE]);
});

test("a command that started is not repeated when waiting for it fails", async () => {
  await transport.run("sbx", "true");
  take();
  exec = async () => ({ status: "running", pid: "1" });
  await expect(transport.run("sbx", "true")).rejects.toMatchObject({ code: "not_found" });
  expect(take()).toEqual([TRUE, "wait", "get"]);
});
