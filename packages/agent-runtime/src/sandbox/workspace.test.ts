import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SandboxTransport } from "./types";
import { readAgentExit, startAgentCommand } from "./workspace";

test("startAgentCommand records OOM exit and fails fast when the agent exits 137", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "gitterm-ws-oom-"));
  const workdir = path.join(home, "repo");
  await Bun.$`mkdir -p ${workdir}`;
  try {
    // Pick an unlikely unused localhost port; the agent exits 137 immediately without binding it.
    const command = startAgentCommand({ command: "exit 137", port: 59_137 }, workdir);
    const started = Date.now();
    const proc = Bun.spawn(["bash", "-c", command], {
      env: { ...process.env, HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    const elapsedMs = Date.now() - started;

    expect(exitCode).toBe(1);
    expect(elapsedMs).toBeLessThan(10_000);
    expect(stderr).toContain("ran out of memory");
    expect(stderr).toContain("larger machine");
    expect((await readFile(path.join(home, ".gitterm", "agent.exit"), "utf8")).trim()).toBe("137");
    expect((await readFile(path.join(home, ".gitterm", "agent.oom"), "utf8")).trim()).toBe("1");

    // A non-OOM crash also fails fast and clears any stale agent.oom from the previous run.
    const crashCommand = startAgentCommand({ command: "exit 2", port: 59_137 }, workdir);
    const crashStarted = Date.now();
    const crashProc = Bun.spawn(["bash", "-c", crashCommand], {
      env: { ...process.env, HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [crashExit, crashStderr] = await Promise.all([
      crashProc.exited,
      new Response(crashProc.stderr).text(),
    ]);
    expect(crashExit).toBe(1);
    expect(Date.now() - crashStarted).toBeLessThan(10_000);
    expect(crashStderr).toContain("exited unexpectedly (exit 2)");
    expect(crashStderr).not.toContain("ran out of memory");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 15_000);

/** A transport whose `run` executes the command with bash under `home`. */
function localTransport(home: string, calls: { timeoutMs?: number }[] = []) {
  return {
    async run(_id: string, command: string, options?: { timeoutMs?: number }) {
      calls.push({ timeoutMs: options?.timeoutMs });
      const proc = Bun.spawn(["bash", "-c", command], {
        env: { ...process.env, HOME: home },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      return { exitCode, stdout, stderr };
    },
  } as unknown as SandboxTransport;
}

test("readAgentExit reads the recorded exit code and OOM marker", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "gitterm-ws-exit-"));
  try {
    const calls: { timeoutMs?: number }[] = [];
    const transport = localTransport(home, calls);

    // Nothing recorded yet: the agent is running or never started.
    expect(await readAgentExit(transport, "sbx")).toBeNull();
    expect(calls[0]?.timeoutMs).toBe(10_000);

    await Bun.$`mkdir -p ${path.join(home, ".gitterm")}`;
    await Bun.write(path.join(home, ".gitterm", "agent.exit"), "2\n");
    expect(await readAgentExit(transport, "sbx")).toEqual({
      exitCode: 2,
      oom: false,
    });

    await Bun.write(path.join(home, ".gitterm", "agent.exit"), "137\n");
    await Bun.write(path.join(home, ".gitterm", "agent.oom"), "1\n");
    expect(await readAgentExit(transport, "sbx")).toEqual({
      exitCode: 137,
      oom: true,
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("readAgentExit returns null when the sandbox cannot be reached", async () => {
  const unreachable = {
    run: async () => {
      throw new Error("sandbox is gone");
    },
  } as unknown as SandboxTransport;
  expect(await readAgentExit(unreachable, "sbx")).toBeNull();

  const failing = {
    run: async () => ({
      exitCode: 255,
      stdout: "",
      stderr: "connection refused",
    }),
  } as unknown as SandboxTransport;
  expect(await readAgentExit(failing, "sbx")).toBeNull();
});

test("readAgentExit reads what startAgentCommand records for an OOM kill", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "gitterm-ws-exit-oom-"));
  const workdir = path.join(home, "repo");
  await Bun.$`mkdir -p ${workdir}`;
  try {
    const command = startAgentCommand({ command: "exit 137", port: 59_138 }, workdir);
    const proc = Bun.spawn(["bash", "-c", command], {
      env: { ...process.env, HOME: home },
      stdout: "ignore",
      stderr: "ignore",
    });
    await proc.exited;
    expect(await readAgentExit(localTransport(home), "sbx")).toEqual({
      exitCode: 137,
      oom: true,
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 15_000);
