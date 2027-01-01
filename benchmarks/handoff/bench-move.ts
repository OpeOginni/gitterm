#!/usr/bin/env bun
/**
 * Measures `moveToCloud` and `returnFromCloud` behind a simulated connection: every remote call
 * waits one round trip, uploads share the uplink, and downloads share the downlink. Provider
 * machine creation time is simulated separately and subtracted from the reported overhead.
 * Nothing is billed and no login or real agent home is read.
 *
 *   bun benchmarks/handoff/bench-move.ts [--rtt 100] [--uplink 20] [--downlink 100] [--provision 1600] [--json]
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs, promisify } from "node:util";
import { piAgent } from "../../packages/move/src/agents/pi";
import { moveToCloud, returnFromCloud, type Cloud } from "../../packages/move/src/flows";
import { localMachine, remoteMachine, type Exec } from "../../packages/move/src/machine";
import { loadRecords } from "../../packages/move/src/records";

const execFileAsync = promisify(execFile);

const { values: flags } = parseArgs({
  options: {
    rtt: { type: "string", default: "100" },
    uplink: { type: "string", default: "20" },
    downlink: { type: "string", default: "100" },
    provision: { type: "string", default: "1600" },
    json: { type: "boolean", default: false },
  },
});

const rttMs = Number(flags.rtt);
const uplinkMbps = Number(flags.uplink);
const downlinkMbps = Number(flags.downlink);
const provisionMs = Number(flags.provision);
const upBytesPerMs = (uplinkMbps * 1_000_000) / 8 / 1000;
const downBytesPerMs = (downlinkMbps * 1_000_000) / 8 / 1000;

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "gitterm-bench-move-")));
const realHome = process.env.HOME;

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Bench",
  GIT_AUTHOR_EMAIL: "bench@example.com",
  GIT_COMMITTER_NAME: "Bench",
  GIT_COMMITTER_EMAIL: "bench@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

const git = (cwd: string, ...args: string[]) => {
  const run = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr}`);
  return run.stdout.trim();
};

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** Stub `pi` and `tmux` binaries so the benchmark never starts real agents or touches tmux. */
const binDir = path.join(root, "bin");
mkdirSync(binDir, { recursive: true });
const fakePi = path.join(binDir, "pi");
writeFileSync(fakePi, "#!/bin/sh\necho 1.6.0\n");
chmodSync(fakePi, 0o755);
writeFileSync(path.join(binDir, "tmux"), "#!/bin/sh\nexit 0\n");
chmodSync(path.join(binDir, "tmux"), 0o755);

const sessionId = "11111111-2222-4333-8444-555555555555";
const encodeCwd = (cwd: string) => `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;

const entryLine = (id: string, parentId: string | null, role: string, text: string) =>
  JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: "2026-11-23T10:00:00.000Z",
    message: { role, content: text, stopReason: "stop" },
  });

/** Generates a Pi JSONL session of at least `targetBytes` with realistic semi-compressible text. */
function writeSession(agentDir: string, cwd: string, targetBytes = 0) {
  const dir = path.join(agentDir, "sessions", encodeCwd(cwd));
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `2026-11-23T10-00-00-000Z_${sessionId}.jsonl`);
  const header = JSON.stringify({
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: "2026-11-23T10:00:00.000Z",
    cwd,
  });
  const lines = [
    header,
    entryLine("m0", null, "user", "Review the checkout snapshot code and optimize handoff."),
    entryLine("m1", "m0", "assistant", "I will inspect the snapshot and flow modules first."),
  ];
  let size = Buffer.byteLength(lines.join("\n")) + 1;
  // Deterministic PRNG producing varied tokens so gzip achieves a realistic ~3-4x ratio.
  const vocab = [
    "function",
    "const",
    "return",
    "async",
    "await",
    "snapshot",
    "workspace",
    "session",
    "commit",
    "branch",
    "remote",
    "checkout",
    "buffer",
    "stream",
    "manifest",
    "digest",
    "restore",
    "capture",
    "upload",
    "download",
    "archive",
    "bundle",
    "verify",
    "status",
    "error",
    "retry",
    "timeout",
    "signal",
    "directory",
    "payload",
    "headers",
    "config",
    "export",
    "import",
    "notify",
    "revision",
    "process",
    "output",
    "stdout",
    "stderr",
  ];
  let seed = 0x12345678;
  const next = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed;
  };
  let turn = 2;
  while (size < targetBytes) {
    const words: string[] = [];
    for (let i = 0; i < 180; i++) {
      const n = next();
      words.push(
        i % 7 === 0
          ? `${vocab[n % vocab.length]}_${(n >>> 8).toString(16)}`
          : vocab[n % vocab.length]!,
      );
    }
    const text = words.join(" ");
    const role = turn % 2 === 0 ? "user" : "assistant";
    const line = entryLine(`m${turn}`, `m${turn - 1}`, role, text);
    lines.push(line);
    size += Buffer.byteLength(line) + 1;
    turn++;
  }
  writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
}

/** Shared bare origin that every scenario clones from. */
const origin = path.join(root, "origin.git");
{
  const seed = path.join(root, "seed");
  mkdirSync(seed, { recursive: true });
  git(seed, "init", "-q", "-b", "main");
  for (let i = 0; i < 10; i++) {
    writeFileSync(
      path.join(seed, `module-${i}.ts`),
      `export const mod${i} = (x: number) => x + ${i};\n`.repeat(20),
    );
  }
  git(seed, "add", ".");
  git(seed, "commit", "-q", "-m", "initial");
  git(root, "clone", "-q", "--bare", seed, origin);
  rmSync(seed, { recursive: true, force: true });
}

type Metrics = {
  ms: number;
  calls: number;
  upKB: number;
  downKB: number;
};

function createHarness(name: string) {
  const dir = path.join(root, name);
  const home = path.join(dir, "home");
  const source = path.join(dir, "source");
  const cloudDir = path.join(dir, "cloud");
  const localAgentDir = path.join(dir, "agent-local");
  const cloudAgentDir = path.join(dir, "agent-cloud");
  mkdirSync(home, { recursive: true });
  mkdirSync(localAgentDir, { recursive: true });
  mkdirSync(cloudAgentDir, { recursive: true });

  git(dir, "clone", "-q", origin, source);
  git(source, "remote", "set-head", "origin", "main");
  // Cloneable HTTPS URL so flows treat origin as cloud-cloneable while fake Cloud clones `origin`.
  git(source, "remote", "set-url", "origin", "https://github.com/bench/repo.git");

  let stats = { calls: 0, up: 0, down: 0 };
  let upFreeAt = 0;
  let downFreeAt = 0;
  const reset = () => {
    stats = { calls: 0, up: 0, down: 0 };
    upFreeAt = 0;
    downFreeAt = 0;
  };
  const pipe = async (bytes: number, which: "up" | "down") => {
    if (bytes <= 0) return;
    const rate = which === "up" ? upBytesPerMs : downBytesPerMs;
    const duration = bytes / rate;
    const now = performance.now();
    const start = Math.max(now, which === "up" ? upFreeAt : downFreeAt);
    const finish = start + duration;
    if (which === "up") upFreeAt = finish;
    else downFreeAt = finish;
    const wait = finish - now;
    if (wait > 0) await sleep(wait);
  };

  const cloudEnv = {
    ...gitEnv,
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    PI_CODING_AGENT_DIR: cloudAgentDir,
    GITTERM_PI_BIN: fakePi,
    GITTERM_PI_TMUX: `bench-pi-${process.pid}`,
  };
  const rawExec: Exec = (command) =>
    new Promise((resolve, reject) => {
      const child = spawn("bash", ["-c", command], { env: cloudEnv });
      let stdout = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ exitCode: code ?? 1, stdout }));
    });
  const timedExec: Exec = async (command) => {
    stats.calls += 1;
    const up = Buffer.byteLength(command);
    stats.up += up;
    await Promise.all([sleep(rttMs / 2), pipe(up, "up")]);
    const result = await rawExec(command);
    const down = Buffer.byteLength(result.stdout);
    stats.down += down;
    await Promise.all([sleep(rttMs / 2), pipe(down, "down")]);
    return result;
  };

  const booted = new Set<string>();
  let created = 0;
  const createMs = Math.floor(provisionMs / 2);
  const readyMs = provisionMs - createMs;

  const cloud: Cloud = {
    async create(input) {
      stats.calls += 1;
      const up = Buffer.byteLength(JSON.stringify(input));
      const down = 256;
      stats.up += up;
      stats.down += down;
      const id = `ws-${name}-${++created}`;
      await Promise.all([
        pipe(up, "up")
          .then(() => sleep(rttMs + createMs))
          .then(() => pipe(down, "down")),
        execFileAsync("git", ["clone", "-q", origin, cloudDir], { env: gitEnv }),
      ]);
      return id;
    },
    async ready(workspaceId, signal) {
      stats.calls += 1;
      const up = 64;
      const down = 512;
      stats.up += up;
      stats.down += down;
      const boot = booted.has(workspaceId) ? 0 : readyMs;
      booted.add(workspaceId);
      await pipe(up, "up");
      await sleep(rttMs + boot, signal);
      await pipe(down, "down");
      return { url: `https://${workspaceId}.bench.invalid`, directory: cloudDir, canExec: true };
    },
    machine: () => remoteMachine(timedExec),
    async end() {
      stats.calls += 1;
      const up = 64;
      const down = 128;
      stats.up += up;
      stats.down += down;
      await pipe(up, "up");
      await sleep(rttMs);
      await pipe(down, "down");
    },
    async gone() {
      stats.calls += 1;
      stats.up += 64;
      stats.down += 64;
      await sleep(rttMs);
      return false;
    },
  };

  const local = localMachine({
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
    PI_CODING_AGENT_DIR: localAgentDir,
    GITTERM_PI_BIN: fakePi,
    GITTERM_PI_TMUX: `bench-pi-${process.pid}`,
  });

  return {
    dir,
    home,
    source,
    cloudDir,
    localAgentDir,
    cloudAgentDir,
    deps: { cloud, local, agent: piAgent, progress: () => {} },
    reset,
    snapshot: (elapsedMs: number, subtractMs = 0): Metrics => ({
      ms: Math.round(elapsedMs - subtractMs),
      calls: stats.calls,
      upKB: Math.round(stats.up / 1024),
      downKB: Math.round(stats.down / 1024),
    }),
  };
}

const results: Record<string, Metrics> = {};

async function measureMove(
  name: string,
  setup: (h: ReturnType<typeof createHarness>) => void,
  changes = true,
) {
  const h = createHarness(name.replace(/[^a-z0-9]+/gi, "-"));
  process.env.HOME = h.home;
  writeSession(h.localAgentDir, h.source);
  setup(h);
  h.reset();
  const started = performance.now();
  await moveToCloud(h.deps, { ref: sessionId, changes, fromSession: false });
  results[name] = h.snapshot(performance.now() - started, provisionMs);
  rmSync(h.dir, { recursive: true, force: true });
}

async function measureReturn(
  name: string,
  cloudWork: (h: ReturnType<typeof createHarness>, cloudRef: string) => void,
) {
  const h = createHarness(name.replace(/[^a-z0-9]+/gi, "-"));
  process.env.HOME = h.home;
  writeSession(h.localAgentDir, h.source);
  await moveToCloud(h.deps, { ref: sessionId, changes: true, fromSession: false });
  const [record] = await loadRecords();
  cloudWork(h, record!.cloudRef);
  h.reset();
  const started = performance.now();
  await returnFromCloud(h.deps, record!, { force: false, end: "delete" });
  results[name] = h.snapshot(performance.now() - started, 0);
  rmSync(h.dir, { recursive: true, force: true });
}

try {
  await measureMove("move: clean", () => {});

  await measureMove("move: 1 changed file", (h) => {
    writeFileSync(
      path.join(h.source, "module-0.ts"),
      `export const mod0 = (x: number) => x + 999;\n`.repeat(20),
    );
  });

  await measureMove("move: 20 unpushed commits", (h) => {
    for (let i = 0; i < 20; i++) {
      writeFileSync(
        path.join(h.source, `feature-${i}.ts`),
        `export const feature${i} = ${JSON.stringify(`payload-${i}-`.repeat(40))};\n`,
      );
      git(h.source, "add", ".");
      git(h.source, "commit", "-q", "-m", `feature ${i}`);
    }
  });

  await measureMove("move: 10 MB conversation", (h) => {
    writeSession(h.localAgentDir, h.source, 10 * 1024 * 1024);
  });

  await measureReturn("return: nothing changed", () => {});

  await measureReturn("return: 3 new commits", (h, cloudRef) => {
    for (let i = 0; i < 3; i++) {
      writeFileSync(
        path.join(h.cloudDir, `cloud-${i}.ts`),
        `export const cloud${i} = ${JSON.stringify(`result-${i}-`.repeat(40))};\n`,
      );
      git(h.cloudDir, "add", ".");
      git(h.cloudDir, "commit", "-q", "-m", `cloud commit ${i}`);
    }
    const dir = path.join(h.cloudAgentDir, "sessions", encodeCwd(h.cloudDir));
    const file = path.join(
      dir,
      spawnSync("ls", [dir], { encoding: "utf8" })
        .stdout.trim()
        .split("\n")
        .find((f) => f.endsWith(`_${cloudRef}.jsonl`))!,
    );
    const extra = [
      entryLine("c1", "m1", "user", "Implement the three cloud modules."),
      entryLine("c2", "c1", "assistant", "Done, committed cloud-0.ts through cloud-2.ts."),
    ].join("\n");
    writeFileSync(file, `${spawnSync("cat", [file], { encoding: "utf8" }).stdout}${extra}\n`);
  });
} finally {
  process.env.HOME = realHome;
  rmSync(root, { recursive: true, force: true });
}

if (flags.json) {
  console.log(JSON.stringify({ provisionMs, rttMs, uplinkMbps, downlinkMbps, results }));
} else {
  console.log(
    `${rttMs} ms RTT, ${uplinkMbps} Mbit/s up, ${downlinkMbps} Mbit/s down (excludes fixed ${provisionMs} ms provider create time)`,
  );
  console.table(results);
}
process.exit(0);
