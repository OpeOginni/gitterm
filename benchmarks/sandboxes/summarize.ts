import { GROUPS, METRICS, USE_CASES, type RunFile } from "./metrics.ts";

export type MetricSummary = { median: number; min: number; max: number; n: number };

export type Summary = {
  generatedAt: string;
  runs: Array<{ runId: string; startedAt: string; runner: RunFile["runner"]; samples: number }>;
  config: RunFile["config"];
  providers: Record<
    string,
    RunFile["providers"][string] & {
      samples: number;
      machine: Record<string, string>;
      metrics: Record<string, MetricSummary>;
      /** Metric or step to the most recent reason it has no value. */
      errors: Record<string, string>;
    }
  >;
};

const median = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

/** Merges runs made with the same settings into one median per provider and metric. */
export function summarize(files: RunFile[]): Summary {
  const [first] = files;
  if (!first) throw new Error("No result files");
  for (const file of files)
    if (JSON.stringify(file.config) !== JSON.stringify(first.config))
      throw new Error(`Run ${file.runId} used different settings and cannot be merged.`);
  const providers: Summary["providers"] = {};
  for (const file of files) {
    for (const [key, info] of Object.entries(file.providers)) {
      const samples = file.samples.filter((sample) => sample.provider === key);
      const entry = (providers[key] ??= {
        ...info,
        samples: 0,
        machine: {},
        metrics: {},
        errors: {},
      });
      Object.assign(entry, info);
      entry.samples += samples.length;
      for (const sample of samples) {
        if (sample.machine) entry.machine = sample.machine;
        Object.assign(entry.errors, sample.errors);
      }
    }
  }
  for (const [key, entry] of Object.entries(providers)) {
    const samples = files.flatMap((file) =>
      file.samples.filter((sample) => sample.provider === key),
    );
    for (const metric of METRICS) {
      const values = samples
        .map((sample) => sample.metrics[metric.id])
        .filter((value): value is number => typeof value === "number");
      if (!values.length) continue;
      entry.metrics[metric.id] = {
        median: Number(median(values).toFixed(2)),
        min: Math.min(...values),
        max: Math.max(...values),
        n: values.length,
      };
      // A metric that has a value is not reported as failing.
      delete entry.errors[metric.id];
    }
  }
  return {
    generatedAt: new Date().toISOString(),
    runs: files.map((file) => ({
      runId: file.runId,
      startedAt: file.startedAt,
      runner: file.runner,
      samples: file.samples.length,
    })),
    config: first.config,
    providers,
  };
}

const format = (value: number, unit: string) =>
  unit === "ms"
    ? value >= 10_000
      ? `${(value / 1000).toFixed(1)} s`
      : `${Math.round(value)} ms`
    : unit === "bool"
      ? value === 1
        ? "yes"
        : value === 0
          ? "no"
          : "mixed"
      : `${value} ${unit}`;

export function printSummary(summary: Summary) {
  const keys = Object.keys(summary.providers);
  const width = 18;
  const row = (label: string, cells: string[]) =>
    console.log(label.padEnd(36) + cells.map((cell) => cell.padStart(width)).join(""));
  row(
    "",
    keys.map((key) => summary.providers[key]!.label),
  );
  row(
    "samples",
    keys.map((key) => String(summary.providers[key]!.samples)),
  );
  row(
    "machine",
    keys.map((key) => {
      const machine = summary.providers[key]!.machine;
      return machine.cpus
        ? `${machine.cpu_quota || machine.cpus} cpu ${(Number(machine.memory_mib) / 1024).toFixed(1)} GB`
        : "-";
    }),
  );
  for (const [group, title] of Object.entries(GROUPS)) {
    console.log(`\n${title}`);
    for (const metric of METRICS.filter((entry) => entry.group === group)) {
      const values = keys.map((key) => summary.providers[key]!.metrics[metric.id]?.median);
      const present = values.filter((value): value is number => value !== undefined);
      const best =
        present.length > 1 && metric.unit !== "bool"
          ? metric.better === "lower"
            ? Math.min(...present)
            : Math.max(...present)
          : undefined;
      row(
        `  ${metric.label}`,
        values.map((value) =>
          value === undefined ? "-" : `${format(value, metric.unit)}${value === best ? " *" : ""}`,
        ),
      );
    }
  }
  console.log("\n* best of the providers shown");
  for (const useCase of USE_CASES) {
    console.log(`\n${useCase.label}`);
    for (const [name, id] of [
      ["cold", useCase.cold],
      ["from a snapshot", useCase.snapshot],
    ] as const) {
      const ranked = keys
        .map((key) => ({ key, value: summary.providers[key]!.metrics[id]?.median }))
        .filter((entry): entry is { key: string; value: number } => entry.value !== undefined)
        .toSorted((a, b) => a.value - b.value);
      console.log(
        `  ${name}: ${ranked.map((entry) => `${summary.providers[entry.key]!.label} ${format(entry.value, "ms")}`).join(", ") || "no complete run"}`,
      );
    }
  }
  for (const key of keys) {
    const errors = Object.entries(summary.providers[key]!.errors);
    if (!errors.length) continue;
    console.log(`\n${summary.providers[key]!.label} did not complete:`);
    for (const [id, reason] of errors) console.log(`  ${id}: ${reason}`);
  }
}
