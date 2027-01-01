import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { remoteMachine } from "./machine.js";

/** A workspace that is this machine's shell, which, like some providers, throws on failure. */
function shell(limit = 120_000, greeting = "") {
  const commands: string[] = [];
  const exec = async (command: string) => {
    if (Buffer.byteLength(command) > limit)
      throw new Error(`command of ${command.length} characters`);
    commands.push(command);
    const child = spawn("bash", ["-c", command]);
    let stdout = greeting;
    child.stdout.on("data", (chunk) => (stdout += chunk));
    const exitCode = await new Promise<number>((resolve) =>
      child.on("close", (code) => resolve(code ?? 1)),
    );
    if (exitCode !== 0) throw new Error(`exit ${exitCode}`);
    return { exitCode, stdout };
  };
  return { exec, commands };
}

test("files go up and come back intact under the exe.dev command limit", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "gitterm-machine-"));
  try {
    const { exec, commands } = shell(63_000, "Welcome to your workspace\n");
    const machine = remoteMachine(exec);
    for (const size of [0, 10, 55 << 10, 200_000, 7 << 20]) {
      const data = randomBytes(size);
      const file = path.join(dir, `f${size}`);
      await machine.writeFile(file, data);
      expect((await readFile(file)).equals(data)).toBe(true);
      expect((await machine.readFile(file)).equals(data)).toBe(true);
    }
    expect(commands.length).toBeGreaterThan(10);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failed chunk stops the upload, and cleanup waits for the chunks in flight", async () => {
  let started = 0;
  let running = 0;
  let runningAtCleanup: number | undefined;
  const machine = remoteMachine(async (command) => {
    if (command.startsWith("{ rm -rf")) {
      runningAtCleanup = running;
      return { exitCode: 0, stdout: "\n__GITTERM_EXIT__0\n" };
    }
    const first = started++ === 0;
    running++;
    await Bun.sleep(first ? 1 : 20);
    running--;
    if (first) throw new Error("connection lost");
    return { exitCode: 0, stdout: "\n__GITTERM_EXIT__0\n" };
  });
  await expect(machine.writeFile("/tmp/big", randomBytes(3 << 20))).rejects.toThrow(
    "connection lost",
  );
  expect(started).toBe(16);
  expect(runningAtCleanup).toBe(0);
});

test("a failing script reports its exit code instead of throwing", async () => {
  const machine = remoteMachine(shell().exec);
  const result = await machine.script(
    tmpdir(),
    "process.stdout.write(process.argv[1]); process.exit(3)",
    ["a b'c"],
  );
  expect(result).toEqual({ exit: 3, stdout: "a b'c" });
});
