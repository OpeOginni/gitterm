import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PREPARE_STAGE_SCRIPT, RESTORE_SCRIPT } from "../../packages/move/src/checkout/restore.ts";
import { captureSnapshot } from "../../packages/move/src/checkout/snapshot.ts";

/** The repository every provider clones, installs, checks and tests. Small, with a lockfile. */
export const REPO = "https://github.com/tj/commander.js";
export const REF = "v14.0.0";
export const STAGE = ".gitterm-handoff-0000-bec0";
export const VERIFIED = "GITTERM_HANDOFF_VERIFIED";

/** The scripts read `process.argv[1]` as `node -e` gives it; run from a file, drop the file. */
const asFile = (script: string) => `process.argv.splice(1, 1);\n${script}`;
export const PREPARE_FILE = Buffer.from(asFile(PREPARE_STAGE_SCRIPT));
export const RESTORE_FILE = Buffer.from(asFile(RESTORE_SCRIPT));

/** The same bytes on every run, and incompressible like real binary files. */
export function pseudoRandom(bytes: number, seed = 0x9e3779b9): Buffer {
  const out = Buffer.alloc(bytes);
  let state = seed;
  for (let index = 0; index < bytes; index += 4) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out.writeUInt32LE(state >>> 0, Math.min(index, bytes - 4));
  }
  return out;
}

/**
 * A local checkout in the middle of work: one commit origin lacks, an edited file and a
 * 2 MiB untracked file, captured with the code `/cloud` uses. The same payload goes to every
 * provider.
 */
export async function buildMoveFixture(): Promise<{ encoded: Buffer; bytes: number }> {
  const dir = mkdtempSync(path.join(tmpdir(), "gitterm-bench-move-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=bench", "-c", "user.email=bench@example.com", ...args], {
      cwd: dir,
      stdio: "pipe",
    });
  try {
    execFileSync("git", ["clone", "-q", REPO, dir], { stdio: "pipe" });
    git("checkout", "-q", "-b", "bench-session", REF);
    writeFileSync(path.join(dir, "BENCH.md"), "A commit made before the move.\n");
    git("add", "BENCH.md");
    git("commit", "-q", "-m", "Work in progress");
    appendFileSync(path.join(dir, "Readme.md"), "\nAn uncommitted edit.\n");
    writeFileSync(path.join(dir, "bench-asset.bin"), pseudoRandom(2 * 1024 * 1024));
    const snapshot = await captureSnapshot(dir, true);
    return { encoded: snapshot.encoded, bytes: snapshot.encoded.byteLength };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
