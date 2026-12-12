import { createHash, randomBytes } from "node:crypto";
import { ENSURE_NODE_COMMAND } from "../../packages/schema/src/agent-install.ts";
import type { Box, Driver } from "./drivers.ts";
import { TOTALS, type Sample } from "./metrics.ts";
import {
  PREPARE_FILE,
  pseudoRandom,
  REF,
  REPO,
  RESTORE_FILE,
  STAGE,
  VERIFIED,
} from "./move-fixture.ts";

/** Pinned so every provider and every run installs the same agent. */
export const AGENT_PACKAGE = "@opencode/cli@2.4.5";
const AGENT_PORT = 4096;
const TRANSFER_BYTES = 4 * 1024 * 1024;
const DOWNLOAD_URL = "https://nodejs.org/dist/v22.12.0/node-v22.12.0-linux-x64.tar.xz";
/** Tools the benchmark installs go to `~/.local`, ahead of anything the image ships. */
const PATH = 'export PATH="$HOME/.local/bin:$PATH"; ';

export type Tracker = {
  add(kind: "sandbox" | "snapshot", id: string): void;
  remove(kind: "sandbox" | "snapshot", id: string): void;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const message = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 300);
const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const quantile = (values: number[], q: number) => {
  const sorted = values.toSorted((a, b) => a - b);
  const index = q * (sorted.length - 1);
  const low = sorted[Math.floor(index)]!;
  return low + (sorted[Math.ceil(index)]! - low) * (index % 1);
};

/** Runs a command that must succeed. */
async function sh(
  box: Box,
  command: string,
  options: { cwd?: string; timeoutMs?: number; env?: Record<string, string> } = {},
) {
  const result = await box.run(PATH + command, options);
  if (result.exitCode !== 0)
    throw new Error(
      `exit ${result.exitCode}: ${(result.stderr || result.stdout).trim().split("\n").slice(-3).join(" ").slice(-300)}`,
    );
  return result.stdout;
}

export async function runSample(
  driver: Driver,
  sample: number,
  fixture: { encoded: Buffer },
  tracker: Tracker,
  options: { snapshots: boolean; log: (text: string) => void },
): Promise<Sample> {
  const metrics: Record<string, number> = {};
  const errors: Record<string, string> = {};
  const result: Sample = {
    provider: driver.provider,
    sample,
    startedAt: new Date().toISOString(),
    metrics,
    errors,
  };
  const { log } = options;

  /** Failures already stored under a metric, so the enclosing block does not repeat them. */
  const recorded = new WeakSet<object>();
  /** Times one step. A failure is recorded under the metric and thrown to end the block. */
  async function timed<T>(id: string, run: () => Promise<T>): Promise<T> {
    const started = performance.now();
    try {
      const value = await run();
      metrics[id] = Math.round(performance.now() - started);
      log(`${id} ${metrics[id]}`);
      return value;
    } catch (error) {
      errors[id] = message(error);
      log(`${id} FAILED ${errors[id]}`);
      if (error && typeof error === "object") recorded.add(error);
      throw error;
    }
  }
  /** A group of steps that depend on each other. One failing does not stop the next group. */
  async function block(name: string, run: () => Promise<unknown>) {
    try {
      await run();
    } catch (error) {
      if (!(error && typeof error === "object" && recorded.has(error)))
        errors[name] ??= message(error);
    }
  }

  const password = randomBytes(12).toString("hex");
  const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const answersInside = `curl -sf -o /dev/null --max-time 2 -u opencode:${password} http://127.0.0.1:${AGENT_PORT}/api/info`;
  const startAgent = (box: Box, directory: string) =>
    sh(
      box,
      `cd ${directory} && (OPENCODE_PASSWORD=${password} nohup setsid opencode serve --hostname 0.0.0.0 --port ${AGENT_PORT} > /tmp/opencode.log 2>&1 < /dev/null &); ` +
        `i=0; until ${answersInside}; do i=$((i+1)); [ $i -lt 900 ] || { tail -5 /tmp/opencode.log >&2; exit 1; }; sleep 0.1; done`,
      { timeoutMs: 120_000 },
    );
  /** Asks the agent's API through the provider's URL until it answers. Returns the request. */
  async function reachable(box: Box) {
    const preview = await box.preview(AGENT_PORT);
    const url = new URL(preview.url);
    url.pathname = "/api/info";
    const request = () =>
      fetch(url, {
        headers: { ...preview.headers, authorization: auth },
        signal: AbortSignal.timeout(10_000),
      }).then(async (response) => {
        await response.arrayBuffer();
        return response.status;
      });
    const deadline = Date.now() + 120_000;
    let last = "no response";
    while (Date.now() < deadline) {
      try {
        const status = await request();
        if (status === 200) return request;
        last = `status ${status}`;
      } catch (error) {
        last = message(error);
      }
      await sleep(100);
    }
    throw new Error(`The agent did not answer through ${url.host}: ${last}`);
  }
  async function moveIn(box: Box, directory: string, prefix: "move" | "snap.move") {
    const id = (step: string) => (prefix === "move" ? `move.${step}_ms` : `snap.move_${step}_ms`);
    await timed(id("upload"), async () => {
      await sh(box, `node "$HOME/bench/prepare.js" ${STAGE}`, { cwd: directory });
      await box.writeFile(`${directory}/${STAGE}/snapshot.bin`, fixture.encoded);
    });
    await timed(id("restore"), async () => {
      const out = await sh(box, `node "$HOME/bench/restore.js" ${STAGE}`, {
        cwd: directory,
        timeoutMs: 120_000,
      });
      if (!out.includes(VERIFIED)) throw new Error(`Restore was not verified: ${out.slice(-200)}`);
    });
  }

  /** Sandboxes and the snapshot still to delete. Closures fill these, so they are not `let`s. */
  const live = new Map<string, Box>();
  const saved: { snapshot?: string; cleanupId?: string } = {};
  const onAllocated = (created: Box) => {
    if (live.has(created.id)) return;
    live.set(created.id, created);
    tracker.add("sandbox", created.id);
  };
  const create = async (snapshot?: string) => {
    const created = await driver.create({ snapshot, onAllocated });
    onAllocated(created);
    return created;
  };
  try {
    // Cold start. Nothing else can run without it.
    const coldStarted = performance.now();
    const first = await timed("cold.create_ms", () => create());
    await sh(first, "echo ok");
    metrics["cold.first_command_ms"] = Math.round(performance.now() - coldStarted);
    log(`cold.first_command_ms ${metrics["cold.first_command_ms"]}`);

    const probe = await sh(
      first,
      [
        'echo "home=$HOME"',
        'echo "user=$(id -un)"',
        'echo "cpus=$(nproc)"',
        // Containers report the host's cores; the cgroup quota is what the sandbox may use.
        'echo "cpu_quota=$(awk \'$1 != "max" {printf "%.1f", $1/$2}\' /sys/fs/cgroup/cpu.max 2>/dev/null)"',
        "echo \"memory_mib=$(awk '/MemTotal/{print int($2/1024)}' /proc/meminfo)\"",
        "echo \"cpu_model=$(awk -F': ' '/model name/{print $2; exit}' /proc/cpuinfo)\"",
        'echo "arch=$(uname -m)"',
        'echo "kernel=$(uname -r)"',
        'echo "os=$(. /etc/os-release && echo "$PRETTY_NAME")"',
        'echo "node=$(node -v 2>/dev/null)"',
        'echo "git=$(git --version 2>/dev/null)"',
        'echo "preinstalled_agents=$(for a in opencode claude codex; do command -v $a >/dev/null 2>&1 && printf "%s " $a; done)"',
      ].join("; "),
    );
    const machine = Object.fromEntries(
      probe
        .split("\n")
        .filter((line) => line.includes("="))
        .map((line) => [
          line.slice(0, line.indexOf("=")),
          line.slice(line.indexOf("=") + 1).trim(),
        ]),
    );
    result.machine = machine;
    const home = machine.home;
    if (!home?.startsWith("/")) throw new Error(`Could not read the home directory: ${probe}`);
    const bench = `${home}/bench`;
    await sh(first, `mkdir -p ${bench}`);

    await block("exec", async () => {
      for (let index = 0; index < 2; index += 1) await sh(first, "true");
      const timings: number[] = [];
      for (let index = 0; index < 20; index += 1) {
        const started = performance.now();
        await sh(first, "true");
        timings.push(performance.now() - started);
      }
      metrics["exec.latency_p50_ms"] = Math.round(quantile(timings, 0.5));
      metrics["exec.latency_p95_ms"] = Math.round(quantile(timings, 0.95));
      log(`exec p50 ${metrics["exec.latency_p50_ms"]} p95 ${metrics["exec.latency_p95_ms"]}`);
      await timed("exec.parallel8_ms", () =>
        Promise.all(Array.from({ length: 8 }, () => sh(first, "true"))),
      );
    });

    await block("files", async () => {
      const small = pseudoRandom(4096, 7);
      const timings: number[] = [];
      for (let index = 0; index < 10; index += 1) {
        const started = performance.now();
        await first.writeFile(`${bench}/small-${index}.bin`, small);
        timings.push(performance.now() - started);
      }
      metrics["files.write_small_p50_ms"] = Math.round(quantile(timings, 0.5));
      const payload = pseudoRandom(TRANSFER_BYTES, 11);
      let started = performance.now();
      await first.writeFile(`${bench}/transfer.bin`, payload);
      metrics["files.upload_mibps"] = Number(
        (TRANSFER_BYTES / 1048576 / ((performance.now() - started) / 1000)).toFixed(2),
      );
      started = performance.now();
      const back = await first.readFile(`${bench}/transfer.bin`);
      const seconds = (performance.now() - started) / 1000;
      if (digest(back) !== digest(payload)) throw new Error("The downloaded file differs");
      metrics["files.download_mibps"] = Number((TRANSFER_BYTES / 1048576 / seconds).toFixed(2));
      log(
        `files small ${metrics["files.write_small_p50_ms"]} up ${metrics["files.upload_mibps"]} down ${metrics["files.download_mibps"]}`,
      );
    });

    await block("setup", () =>
      timed("setup.toolchain_ms", () =>
        sh(
          first,
          [
            "set -e",
            ENSURE_NODE_COMMAND,
            "command -v git >/dev/null 2>&1 || { (sudo apt-get update -qq && sudo apt-get install -y -qq git) || sudo dnf install -y -q git; }",
            "git config --global user.name bench && git config --global user.email bench@example.com",
          ].join("\n"),
          { timeoutMs: 300_000 },
        ),
      ),
    );

    await block("machine", async () => {
      await first.writeFile(
        `${bench}/workload.cjs`,
        await Bun.file(new URL("./inside-workload.cjs", import.meta.url)).bytes(),
      );
      const out = await sh(first, `node ${bench}/workload.cjs`, { timeoutMs: 180_000 });
      const line = out.split("\n").find((entry) => entry.startsWith("BENCH_RESULT="));
      if (!line) throw new Error(`The workload printed no result: ${out.slice(-200)}`);
      Object.assign(metrics, JSON.parse(line.slice("BENCH_RESULT=".length)));
      const speed = await sh(
        first,
        `curl -fsSL -o /dev/null -w '%{speed_download}' ${DOWNLOAD_URL}`,
        {
          timeoutMs: 180_000,
        },
      );
      metrics["net.download_mbit"] = Number(((Number(speed.trim()) * 8) / 1e6).toFixed(1));
      log(`machine ${line.slice("BENCH_RESULT=".length)} net ${metrics["net.download_mbit"]}`);
    });

    const work = `${bench}/work`;
    await block("work", async () => {
      await timed("work.clone_ms", () =>
        sh(first, `git clone -q --depth 1 --branch ${REF} ${REPO} ${work}`, { timeoutMs: 180_000 }),
      );
      await timed("work.install_ms", () =>
        sh(first, "npm ci --no-audit --fund=false", { cwd: work, timeoutMs: 600_000 }),
      );
      await timed("work.typecheck_ms", () =>
        sh(first, "npx tsc -p tsconfig.js.json", { cwd: work, timeoutMs: 300_000 }),
      );
      await timed("work.test_ms", () => sh(first, "npx jest", { cwd: work, timeoutMs: 600_000 }));
    });

    const move = `${bench}/move`;
    const moveAgain = `${bench}/move-again`;
    await block("agent", async () => {
      await timed("agent.install_ms", () =>
        sh(
          first,
          `npm install -g --prefix "$HOME/.local" --no-audit --fund=false ${AGENT_PACKAGE}`,
          {
            timeoutMs: 600_000,
          },
        ),
      );
      machine.agent = (await sh(first, "opencode --version")).trim();
      await first.writeFile(`${bench}/prepare.js`, PREPARE_FILE);
      await first.writeFile(`${bench}/restore.js`, RESTORE_FILE);
      await timed("move.clone_ms", () =>
        sh(first, `git clone -q ${REPO} ${move}`, { timeoutMs: 180_000 }),
      );
      // An untouched second clone, for the same move after a snapshot.
      await sh(first, `cp -r ${move} ${moveAgain}`);
      await moveIn(first, move, "move");
      const started = performance.now();
      await timed("agent.start_ms", () => startAgent(first, move));
      const request = await reachable(first);
      metrics["agent.reachable_ms"] = Math.round(performance.now() - started);
      log(`agent.reachable_ms ${metrics["agent.reachable_ms"]}`);
      const timings: number[] = [];
      for (let index = 0; index < 15; index += 1) {
        const at = performance.now();
        if ((await request()) !== 200) throw new Error("The agent stopped answering");
        timings.push(performance.now() - at);
      }
      metrics["agent.api_p50_ms"] = Math.round(quantile(timings, 0.5));
      log(`agent.api_p50_ms ${metrics["agent.api_p50_ms"]}`);
    });

    await block("pause", async () => {
      await timed("pause.ms", () => first.pause());
      const started = performance.now();
      await timed("resume.first_command_ms", async () => {
        await first.resume();
        await sh(first, "echo ok");
      });
      if (metrics["agent.api_p50_ms"] === undefined) return;
      const kept = (await first.run(answersInside)).exitCode === 0;
      metrics["resume.processes_kept"] = kept ? 1 : 0;
      if (!kept) await startAgent(first, move);
      await reachable(first);
      metrics["resume.agent_reachable_ms"] = Math.round(performance.now() - started);
      log(`resume kept ${kept} agent_reachable ${metrics["resume.agent_reachable_ms"]}`);
    });

    if (options.snapshots && driver.snapshots !== "none") {
      await block("snapshot", async () => {
        // Every provider boots the snapshot without a running agent and starts it.
        await sh(first, "pkill -f '[o]pencode serve' || true; sleep 1");
        const name = `gitterm-bench-${randomBytes(5).toString("hex")}`;
        // Named snapshots can outlive a timeout while the provider finishes saving.
        if (driver.provider === "boat" || driver.provider === "daytona") {
          saved.cleanupId = name;
          tracker.add("snapshot", name);
        }
        saved.snapshot = await timed("snapshot.save_ms", () => first.snapshot(name));
        if (!saved.cleanupId) {
          saved.cleanupId = saved.snapshot;
          tracker.add("snapshot", saved.snapshot);
        }
      });
    }

    await block("destroy", async () => {
      await timed("destroy.ms", () => first.destroy());
      live.delete(first.id);
      tracker.remove("sandbox", first.id);
    });

    const from = saved.snapshot;
    if (from) {
      await block("snap", async () => {
        // The first boot of a new snapshot can be slower than every later one, and a snapshot
        // is made once and booted many times. Record the first, measure the second.
        const firstBoot = performance.now();
        const warm = await create(from);
        await sh(warm, "echo ok");
        metrics["snap.first_boot_ms"] = Math.round(performance.now() - firstBoot);
        log(`snap.first_boot_ms ${metrics["snap.first_boot_ms"]}`);
        await warm.destroy();
        live.delete(warm.id);
        tracker.remove("sandbox", warm.id);

        const started = performance.now();
        const booted = await timed("snap.create_ms", () => create(from));
        await sh(booted, "echo ok");
        metrics["snap.first_command_ms"] = Math.round(performance.now() - started);
        log(`snap.first_command_ms ${metrics["snap.first_command_ms"]}`);
        await block("snap.work", () =>
          timed("snap.test_ms", () => sh(booted, "npx jest", { cwd: work, timeoutMs: 600_000 })),
        );
        await block("snap.move", async () => {
          await moveIn(booted, moveAgain, "snap.move");
          const at = performance.now();
          await startAgent(booted, moveAgain);
          await reachable(booted);
          metrics["snap.agent_reachable_ms"] = Math.round(performance.now() - at);
          log(`snap.agent_reachable_ms ${metrics["snap.agent_reachable_ms"]}`);
        });
      });
    }
  } catch (error) {
    errors.sample ??= message(error);
    log(`sample FAILED ${errors.sample}`);
  } finally {
    // Never leave a billable sandbox or snapshot behind.
    for (const [id, leftover] of live) {
      await leftover.destroy().then(
        () => tracker.remove("sandbox", id),
        (error) => log(`could not delete sandbox ${id}: ${message(error)}`),
      );
    }
    if (saved.cleanupId) {
      const id = saved.cleanupId;
      await driver.deleteSnapshot?.(id).then(
        () => tracker.remove("snapshot", id),
        (error) => log(`could not delete snapshot ${id}: ${message(error)}`),
      );
    }
  }

  for (const [total, parts] of Object.entries(TOTALS)) {
    if (parts.every((part) => typeof metrics[part] === "number"))
      metrics[total] = parts.reduce((sum, part) => sum + metrics[part]!, 0);
  }
  return result;
}
