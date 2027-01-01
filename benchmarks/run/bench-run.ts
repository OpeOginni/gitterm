/**
 * What `gitterm run` costs on top of the command itself, against a local Docker container behind a
 * simulated connection: every call to the sandbox waits one round trip, and uploads take as long
 * as the uplink needs. Nothing is billed and no login is read.
 *
 *   bun benchmarks/run/bench-run.ts [--rtt 100] [--uplink 20] [--json]
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { createDockerSandboxBackend } from "../../packages/sdk/src/sandbox/docker-backend.test-helper";
import * as actual from "../../packages/sdk/src/sandbox/index";
import { approveEverywhere } from "../../packages/sdk/src/project";

const { values: flags } = parseArgs({
  options: {
    rtt: { type: "string", default: "100" },
    uplink: { type: "string", default: "20" },
    json: { type: "boolean", default: false },
  },
});
const rttMs = Number(flags.rtt);
const bytesPerMs = (Number(flags.uplink) * 1_000_000) / 8 / 1000;
const repository = path.resolve(import.meta.dir, "../..");
const label = `bench-run-${process.pid}`;
const home = realpathSync(mkdtempSync(path.join(tmpdir(), "gitterm-bench-run-")));

let calls: string[] = [];
let uploaded = 0;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const docker = createDockerSandboxBackend("e2b", label);
/** Every call the sandbox backend gets, slowed down as the connection would. */
const backend = new Proxy(docker, {
  get(target, name) {
    const value = Reflect.get(target, name);
    if (typeof value !== "function") return value;
    return async (...args: unknown[]) => {
      calls.push(String(name));
      const bytes = args.reduce(
        (sum: number, arg) =>
          sum +
          (arg instanceof Uint8Array
            ? arg.byteLength
            : typeof arg === "string"
              ? Buffer.byteLength(arg)
              : 0),
        0,
      );
      uploaded += bytes;
      await sleep(rttMs + bytes / bytesPerMs);
      return value.apply(target, args);
    };
  },
});
Bun.plugin({
  name: "bench-backend",
  setup(build) {
    build.module("@gitterm/sdk/sandbox", () => ({
      exports: { ...actual, createSandboxBackend: () => backend },
      loader: "object",
    }));
  },
});

process.env.HOME = home;
process.env.XDG_STATE_HOME = path.join(home, "state");
process.env.E2B_API_KEY = "e2b_0000";
mkdirSync(path.join(home, ".config/gitterm"), { recursive: true });
writeFileSync(
  path.join(home, ".config/gitterm/sandbox.json"),
  '{"provider":"e2b","apiKey":"{env:E2B_API_KEY}"}',
);
approveEverywhere("e2b/@default");

const { runCommand } = await import("../../packages/cli/src/cmd/run");
const results: Record<string, { ms: number; calls: number; uploadedKB: number; exit: unknown }> =
  {};
const checkout = path.join(home, "checkout");

async function measure(name: string, command: string, commandMs = 0, times = 1) {
  calls = [];
  uploaded = 0;
  process.exitCode = 0;
  const quiet = { write: process.stdout.write, error: console.error };
  process.stdout.write = () => true;
  console.error = () => {};
  const began = performance.now();
  await Promise.all(
    Array.from({ length: times }, () =>
      runCommand({ command: [command], install: false, dir: checkout } as never),
    ),
  );
  const ms = Math.round(performance.now() - began - commandMs);
  process.stdout.write = quiet.write;
  console.error = quiet.error;
  results[name] = {
    ms,
    calls: calls.length,
    uploadedKB: Math.round(uploaded / 1024),
    exit: process.exitCode,
  };
}

try {
  // This repository's own files at HEAD, so local changes never move the numbers.
  spawnSync("git", ["clone", "-q", "--depth", "1", `file://${repository}`, checkout]);
  await measure("first run", "true");
  await measure("nothing changed", "true");
  writeFileSync(path.join(checkout, "README.md"), `changed ${Date.now()}\n`);
  await measure("one file changed", "true");
  await measure("3 s command", "sleep 3", 3_000);
  await measure("5 MB of output", "head -c 5000000 /dev/zero | tr '\\0' 'x' | fold -w 100");
  await measure("4 at once", "true", 0, 4);
  await measure("command fails", "exit 7");
} finally {
  const ids = spawnSync("docker", ["ps", "-aq", "--filter", `label=gitterm_test_run=${label}`], {
    encoding: "utf8",
  }).stdout.split("\n");
  if (ids[0]) spawnSync("docker", ["rm", "-f", ...ids.filter(Boolean)]);
  rmSync(home, { recursive: true, force: true });
}
if (flags.json) console.log(JSON.stringify(results));
else {
  console.log(`${rttMs} ms round trip, ${flags.uplink} Mbit/s up; time on top of the command`);
  console.table(results);
}
process.exit(0);
