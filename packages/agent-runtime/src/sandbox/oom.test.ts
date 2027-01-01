import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { OOM_COUNT_SHELL, oomDetectedShell } from "./oom";

/** Runs the shared condition in POSIX `sh`, the way the job runner does. */
async function detected(code: number, before: number, after: number, output: string) {
  const dir = await mkdtemp(path.join(tmpdir(), "gitterm-oom-"));
  try {
    const log = path.join(dir, "output.log");
    await writeFile(log, output);
    const script = `code=${code}; OOM0=${before}; OOM1=${after}; if ${oomDetectedShell("code", "OOM0", "OOM1", '"$1"')}; then echo oom; else echo ok; fi`;
    return (await Bun.$`sh -c ${script} sh ${log}`.text()).trim() === "oom";
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a parallel job's OOM does not mark an ordinary test failure as OOM", async () => {
  expect(await detected(1, 0, 1, "AssertionError: expected 1 to equal 2\n")).toBe(false);
});

test("exit 137 is OOM", async () => {
  expect(await detected(137, 0, 0, "")).toBe(true);
});

test("a wrapper that prints Killed with a rising oom_kill count is OOM", async () => {
  expect(await detected(1, 0, 1, "make: *** [build] Killed\n")).toBe(true);
  expect(await detected(1, 0, 0, "make: *** [build] Killed\n")).toBe(false);
});

test("a Node heap exhaustion is OOM without a rising count", async () => {
  const log = "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n";
  expect(await detected(134, 0, 0, log)).toBe(true);
});

test("a successful job is never OOM", async () => {
  expect(await detected(0, 0, 1, "Killed\n")).toBe(false);
});

test("oom_count runs in POSIX sh and bash and prints a number", async () => {
  for (const shell of ["sh", "bash"]) {
    const out = await Bun.$`${shell} -c ${`${OOM_COUNT_SHELL}; oom_count`}`.text();
    expect(out.trim()).toMatch(/^\d+$/);
  }
});
