import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import dotenv from "dotenv";
import {
  BASE_IMAGE,
  createDriver,
  PROVIDERS,
  SIZE,
  type Driver,
  type Provider,
} from "./drivers.ts";
import type { RunFile, Sample } from "./metrics.ts";
import { buildMoveFixture, REF, REPO } from "./move-fixture.ts";
import { AGENT_PACKAGE, runSample, type Tracker } from "./suite.ts";
import { printSummary, summarize } from "./summarize.ts";

const here = import.meta.dir;
// The same credentials file the provider smoke tests use.
dotenv.config({ path: path.join(here, "../../scripts/.env"), quiet: true });

const RESULTS = path.join(here, "results");
const STATE = path.join(here, "state.json");
const PREPARED = path.join(RESULTS, "prepare.json");

const args = process.argv.slice(2);
const command = args[0] && !args[0].startsWith("--") ? args.shift()! : "run";
const { values, positionals } = parseArgs({
  args,
  allowPositionals: command === "summarize",
  options: {
    provider: { type: "string", default: "all" },
    samples: { type: "string" },
    label: { type: "string" },
    "no-snapshots": { type: "boolean" },
    out: { type: "string" },
  },
});
const readJson = <T>(file: string, fallback: T): T =>
  existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : fallback;

function selected(): Provider[] {
  const value = values.provider;
  if (value === "all") return [...PROVIDERS];
  const names = value.split(",").map((name) => name.trim());
  for (const name of names)
    if (!PROVIDERS.includes(name as Provider))
      throw new Error(`Unknown provider ${name}. Use ${PROVIDERS.join(", ")} or all.`);
  return names as Provider[];
}

/** What is still alive at the provider, kept on disk so a crashed run can be cleaned up. */
type Entry = { provider: Provider; kind: "sandbox" | "snapshot"; id: string };
const tracker = (provider: Provider): Tracker => ({
  add(kind, id) {
    writeFileSync(
      STATE,
      JSON.stringify([...readJson<Entry[]>(STATE, []), { provider, kind, id }], null, 2),
    );
  },
  remove(kind, id) {
    const rest = readJson<Entry[]>(STATE, []).filter(
      (entry) => !(entry.provider === provider && entry.kind === kind && entry.id === id),
    );
    writeFileSync(STATE, JSON.stringify(rest, null, 2));
  },
});

async function cleanup() {
  const providers = selected();
  const entries = readJson<Entry[]>(STATE, []).filter((entry) =>
    providers.includes(entry.provider),
  );
  if (!entries.length) return console.log("Nothing to clean up.");
  for (const entry of entries) {
    try {
      const driver = createDriver(entry.provider);
      if (entry.kind === "sandbox") await driver.destroyById(entry.id);
      else await driver.deleteSnapshot?.(entry.id);
      tracker(entry.provider).remove(entry.kind, entry.id);
      console.log(`Deleted ${entry.provider} ${entry.kind} ${entry.id}`);
    } catch (error) {
      process.exitCode = 1;
      console.log(
        `Could not delete ${entry.provider} ${entry.kind} ${entry.id}: ${(error as Error).message}`,
      );
    }
  }
}

async function prepare() {
  mkdirSync(RESULTS, { recursive: true });
  for (const provider of selected()) {
    const driver = createDriver(provider);
    if (!driver.prepare) {
      console.log(`${driver.label}: nothing to prepare.`);
      continue;
    }
    console.log(`${driver.label}: preparing ${driver.base}`);
    const ms = Math.round(await driver.prepare(tracker(provider)));
    writeFileSync(
      PREPARED,
      JSON.stringify(
        { ...readJson<Record<string, number>>(PREPARED, {}), [provider]: ms },
        null,
        2,
      ),
    );
    console.log(`${driver.label}: prepared in ${(ms / 1000).toFixed(1)} s`);
  }
}

async function run() {
  const samples = Number(values.samples ?? 1);
  if (!Number.isInteger(samples) || samples < 1) throw new Error("--samples must be 1 or more");
  const label = values.label;
  if (!label)
    throw new Error(
      '--label is required: say where this runs from, e.g. --label "Frankfurt, home fibre". Latency depends on it.',
    );
  const snapshots = !values["no-snapshots"];
  // `all` means every provider with credentials; a provider named outright must have them.
  const everyone = values.provider === "all";
  const drivers: Driver[] = selected().flatMap((provider) => {
    try {
      return [createDriver(provider)];
    } catch (error) {
      if (!everyone) throw error;
      console.log(`Skipping ${provider}: ${(error as Error).message}`);
      return [];
    }
  });
  if (!drivers.length) throw new Error("No provider has credentials in scripts/.env.");
  mkdirSync(RESULTS, { recursive: true });

  console.log("Capturing the checkout that gets moved...");
  const fixture = await buildMoveFixture();
  const prepared = readJson<Record<string, number>>(PREPARED, {});
  const runId = new Date().toISOString().replace(/[:.]/g, "-");
  const file: RunFile = {
    schemaVersion: 1,
    runId,
    startedAt: new Date().toISOString(),
    runner: {
      label,
      platform: `${process.platform} ${process.arch}`,
      bun: Bun.version,
      commit: execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: here })
        .toString()
        .trim(),
    },
    config: {
      baseImage: BASE_IMAGE,
      size: SIZE,
      repo: REPO,
      ref: REF,
      agentPackage: AGENT_PACKAGE,
    },
    providers: Object.fromEntries(
      drivers.map((driver) => [
        driver.provider,
        {
          label: driver.label,
          base: driver.base,
          sameImage: driver.sameImage,
          snapshots: driver.snapshots,
          ...(prepared[driver.provider] ? { prepareMs: prepared[driver.provider] } : {}),
        },
      ]),
    ),
    samples: [],
  };
  const output = path.join(RESULTS, `${runId}.json`);
  const save = () => writeFileSync(output, `${JSON.stringify(file, null, 2)}\n`);

  // Providers run side by side; one provider's samples run one after another.
  await Promise.all(
    drivers.map(async (driver) => {
      for (let sample = 1; sample <= samples; sample += 1) {
        const log = (text: string) =>
          console.log(`[${driver.provider} ${sample}/${samples}] ${text}`);
        const result: Sample = await runSample(driver, sample, fixture, tracker(driver.provider), {
          snapshots,
          log,
        });
        file.samples.push(result);
        save();
      }
    }),
  );
  console.log(`\nWrote ${output}\n`);
  printSummary(summarize([file]));
  const left = readJson<Entry[]>(STATE, []);
  if (left.length)
    console.log(
      `\n${left.length} sandbox(es) or snapshot(s) were not deleted. Run: bun ${path.relative(process.cwd(), import.meta.path)} cleanup`,
    );
}

function summary() {
  const files = positionals;
  if (!files.length) throw new Error("Give one or more result files to summarize.");
  const result = summarize(files.map((file) => readJson<RunFile | null>(file, null)!));
  printSummary(result);
  const out = values.out;
  if (out) {
    mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
    console.log(`\nWrote ${out}`);
  }
}

const commands: Record<string, () => unknown> = { run, prepare, cleanup, summarize: summary };
const action = commands[command];
if (!action) {
  console.error(`Unknown command ${command}. Use run, prepare, cleanup or summarize.`);
  process.exit(1);
}
try {
  await action();
  process.exit(process.exitCode ?? 0);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
