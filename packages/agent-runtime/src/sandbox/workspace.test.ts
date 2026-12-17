import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { startAgentCommand } from "./workspace";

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
