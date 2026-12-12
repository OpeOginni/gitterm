/**
 * Every number the benchmark records, and how to read it. The runner, the summary and the
 * website all use this list, so a metric is defined once.
 */

export type MetricUnit = "ms" | "MiB/s" | "Mbit/s" | "M iter/s" | "bool";

export type MetricGroup =
  | "start"
  | "exec"
  | "files"
  | "machine"
  | "work"
  | "agent"
  | "move"
  | "pause"
  | "snapshot";

export type Metric = {
  id: string;
  group: MetricGroup;
  label: string;
  unit: MetricUnit;
  /** Which direction is better. `bool` metrics are 1 for yes. */
  better: "lower" | "higher";
  /** One sentence on what was measured, for the page and the write-up. */
  detail: string;
};

export const GROUPS: Record<MetricGroup, string> = {
  start: "Cold start",
  exec: "Running commands",
  files: "Files over the API",
  machine: "CPU, disk and network",
  work: "A real job: clone, install, typecheck, test",
  agent: "Agent inside the sandbox",
  move: "Moving a session in",
  pause: "Pause and resume",
  snapshot: "Starting from a snapshot",
};

const ms = (id: string, group: MetricGroup, label: string, detail: string): Metric => ({
  id,
  group,
  label,
  unit: "ms",
  better: "lower",
  detail,
});

export const METRICS: Metric[] = [
  ms(
    "cold.create_ms",
    "start",
    "Create call",
    "Time for the provider's create call to return a sandbox from the base image.",
  ),
  ms(
    "cold.first_command_ms",
    "start",
    "Create to first command",
    "From the create call to the output of the first command.",
  ),
  ms(
    "setup.toolchain_ms",
    "start",
    "Add missing tools",
    "Installing Node 22 and git when the base image lacks them. Near zero when it has both.",
  ),

  ms(
    "exec.latency_p50_ms",
    "exec",
    "Command round trip, median",
    "Median of 20 `true` commands run one after another.",
  ),
  ms(
    "exec.latency_p95_ms",
    "exec",
    "Command round trip, p95",
    "95th percentile of the same 20 commands.",
  ),
  ms(
    "exec.parallel8_ms",
    "exec",
    "8 commands at once",
    "Wall time for 8 `true` commands sent together, as an agent does with parallel tool calls.",
  ),

  ms(
    "files.write_small_p50_ms",
    "files",
    "Write a 4 KiB file, median",
    "Median of 10 writes of a 4 KiB file through the provider's file API.",
  ),
  {
    id: "files.upload_mibps",
    group: "files",
    label: "Upload 4 MiB",
    unit: "MiB/s",
    better: "higher",
    detail: "Throughput writing one 4 MiB file of random bytes through the file API.",
  },
  {
    id: "files.download_mibps",
    group: "files",
    label: "Download 4 MiB",
    unit: "MiB/s",
    better: "higher",
    detail: "Throughput reading the same file back, checked byte for byte.",
  },

  {
    id: "cpu.single_miter",
    group: "machine",
    label: "CPU, one core",
    unit: "M iter/s",
    better: "higher",
    detail: "An integer hashing loop in Node on one core.",
  },
  {
    id: "cpu.all_miter",
    group: "machine",
    label: "CPU, all cores",
    unit: "M iter/s",
    better: "higher",
    detail: "The same loop on one worker thread per core, summed.",
  },
  {
    id: "disk.write_mibps",
    group: "machine",
    label: "Disk write, flushed",
    unit: "MiB/s",
    better: "higher",
    detail: "Writing 128 MiB to the home directory and calling fsync.",
  },
  ms(
    "disk.small_files_ms",
    "machine",
    "2,000 small files",
    "Writing, listing and deleting 2,000 files of 4 KiB, the pattern of a package install.",
  ),
  {
    id: "net.download_mbit",
    group: "machine",
    label: "Download speed",
    unit: "Mbit/s",
    better: "higher",
    detail:
      "Downloading the Node 22 Linux tarball (about 28 MB) from nodejs.org inside the sandbox.",
  },

  ms("work.clone_ms", "work", "git clone", "Shallow clone of the pinned repository."),
  ms("work.install_ms", "work", "npm ci", "Installing the lockfile's packages with a cold cache."),
  ms("work.typecheck_ms", "work", "tsc", "Type-checking the project."),
  ms("work.test_ms", "work", "jest", "Running the 110 test files."),
  ms(
    "work.cold_total_ms",
    "work",
    "Nothing to tests passed",
    "Sum of create to first command, missing tools, clone, install, typecheck and tests.",
  ),

  ms(
    "agent.install_ms",
    "agent",
    "Install OpenCode",
    "npm install of the pinned OpenCode CLI, done even where the image already ships one.",
  ),
  ms(
    "agent.start_ms",
    "agent",
    "Start to answering inside",
    "From starting `opencode serve` until its API answers on localhost.",
  ),
  ms(
    "agent.reachable_ms",
    "agent",
    "Start to answering outside",
    "From starting `opencode serve` until its API answers through the provider's public URL.",
  ),
  ms(
    "agent.api_p50_ms",
    "agent",
    "Agent API round trip, median",
    "Median of 15 requests to the agent's API through the provider's URL.",
  ),

  ms("move.clone_ms", "move", "Clone for the move", "Full clone of the pinned repository."),
  ms(
    "move.upload_ms",
    "move",
    "Upload the checkout",
    "Uploading the captured local checkout: a commit, edits and a 2 MiB untracked file.",
  ),
  ms(
    "move.restore_ms",
    "move",
    "Restore the checkout",
    "Running GitTerm's restore script, which rebuilds and verifies the checkout.",
  ),
  ms(
    "move.cold_total_ms",
    "move",
    "Nothing to session ready",
    "Sum of create to first command, missing tools, agent install, clone, upload, restore and agent answering outside.",
  ),

  ms("pause.ms", "pause", "Pause", "Time for the pause call to finish."),
  ms(
    "resume.first_command_ms",
    "pause",
    "Resume to first command",
    "From the resume call to the output of a command.",
  ),
  {
    id: "resume.processes_kept",
    group: "pause",
    label: "Processes survive a pause",
    unit: "bool",
    better: "higher",
    detail: "Whether the agent started before the pause was still answering after the resume.",
  },
  ms(
    "resume.agent_reachable_ms",
    "pause",
    "Resume to agent answering outside",
    "From the resume call until the agent answers through the public URL, restarting it if the pause stopped it.",
  ),
  ms("destroy.ms", "pause", "Delete", "Time for the delete call to finish."),

  ms(
    "snapshot.save_ms",
    "snapshot",
    "Save a snapshot",
    "Saving the set-up sandbox: repository, packages and agent installed.",
  ),
  ms(
    "snap.first_boot_ms",
    "snapshot",
    "First boot of a new snapshot",
    "Create to first command the first time a just-saved snapshot is booted. Not part of any total.",
  ),
  ms(
    "snap.create_ms",
    "snapshot",
    "Create call from snapshot",
    "Time for the create call to return, on the second boot of the snapshot.",
  ),
  ms(
    "snap.first_command_ms",
    "snapshot",
    "Create to first command",
    "From the create call to the output of the first command.",
  ),
  ms("snap.test_ms", "snapshot", "jest", "Running the tests in the saved checkout."),
  ms(
    "work.snap_total_ms",
    "snapshot",
    "Snapshot to tests passed",
    "Sum of create to first command and the tests.",
  ),
  ms("snap.move_upload_ms", "snapshot", "Upload the checkout", "Same upload as the cold move."),
  ms("snap.move_restore_ms", "snapshot", "Restore the checkout", "Same restore as the cold move."),
  ms(
    "snap.agent_reachable_ms",
    "snapshot",
    "Start to answering outside",
    "From starting `opencode serve` until it answers through the public URL.",
  ),
  ms(
    "move.snap_total_ms",
    "snapshot",
    "Snapshot to session ready",
    "Sum of create to first command, upload, restore and agent answering outside.",
  ),
];

/** The two questions the benchmark answers, each with a cold and a snapshot headline. */
export const USE_CASES = [
  {
    key: "agent-work",
    label: "An agent using the sandbox for its work",
    cold: "work.cold_total_ms",
    snapshot: "work.snap_total_ms",
    /** What the agent pays on every command after that. */
    steady: "exec.latency_p50_ms",
  },
  {
    key: "agent-inside",
    label: "Moving a session in and running the agent inside",
    cold: "move.cold_total_ms",
    snapshot: "move.snap_total_ms",
    steady: "agent.api_p50_ms",
  },
] as const;

/** Sums that make up a total, when every part was measured. */
export const TOTALS: Record<string, string[]> = {
  "work.cold_total_ms": [
    "cold.first_command_ms",
    "setup.toolchain_ms",
    "work.clone_ms",
    "work.install_ms",
    "work.typecheck_ms",
    "work.test_ms",
  ],
  "move.cold_total_ms": [
    "cold.first_command_ms",
    "setup.toolchain_ms",
    "agent.install_ms",
    "move.clone_ms",
    "move.upload_ms",
    "move.restore_ms",
    "agent.reachable_ms",
  ],
  "work.snap_total_ms": ["snap.first_command_ms", "snap.test_ms"],
  "move.snap_total_ms": [
    "snap.first_command_ms",
    "snap.move_upload_ms",
    "snap.move_restore_ms",
    "snap.agent_reachable_ms",
  ],
};

export type Sample = {
  provider: string;
  sample: number;
  startedAt: string;
  metrics: Record<string, number>;
  /** Metric or step id to why it has no value. */
  errors: Record<string, string>;
  machine?: Record<string, string>;
};

export type RunFile = {
  schemaVersion: 1;
  runId: string;
  startedAt: string;
  runner: { label: string; platform: string; bun: string; commit: string };
  config: {
    baseImage: string;
    size: { vcpus: number; memoryGb: number };
    repo: string;
    ref: string;
    agentPackage: string;
  };
  providers: Record<
    string,
    { label: string; base: string; sameImage: boolean; snapshots: string; prepareMs?: number }
  >;
  samples: Sample[];
};
