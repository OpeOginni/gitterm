import { createHash, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { lstat, readFile, readlink, realpath } from "node:fs/promises";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { repositoryName } from "@gitterm/schema/sandbox-name";
import type { SandboxBackend } from "./backend.js";
import { createTarGz, type TarEntry } from "./tar.js";

/**
 * Source snapshots for sandbox builds: the working tree exactly as it is on disk
 * (committed, staged, unstaged, and non-ignored untracked files; deleted files absent),
 * without Git history or the conversation. Secret-looking files and submodules are excluded.
 */

/** The synced checkout and Gitterm bookkeeping live below the sandbox user's home. */
export const projectDir = (home: string) => `${home}/project`;
const stateDir = (home: string) => `${home}/.gitterm/source`;
export const MAX_SOURCE_BYTES = 100 * 1024 * 1024;
const MAX_SOURCE_LIMIT_MIB = 1024;

export function sourceLimitBytes(maxSourceMiB?: number): number {
  if (maxSourceMiB === undefined) return MAX_SOURCE_BYTES;
  if (!Number.isInteger(maxSourceMiB) || maxSourceMiB < 1 || maxSourceMiB > MAX_SOURCE_LIMIT_MIB)
    throw new Error(
      `"maxSourceMiB" in the sandbox settings must be a whole number of MiB from 1 to ${MAX_SOURCE_LIMIT_MIB}, not ${maxSourceMiB}.`,
    );
  return maxSourceMiB * 1024 * 1024;
}

export type SnapshotFile = {
  path: string;
  kind: "file" | "executable" | "symlink";
  size: number;
  /** sha256 of the content, or of the link target for symlinks. */
  sha256: string;
};

export type SourceSnapshot = {
  id: string;
  /** sha256 over the sorted manifest. Identifies exactly what runs remotely. */
  digest: string;
  root: string;
  head: string | null;
  files: SnapshotFile[];
  /** Tracked files deleted in the working tree; they are absent from the snapshot. */
  deleted: string[];
  /** Tracked files with uncommitted changes. */
  modified: string[];
  /** Non-ignored untracked files included in the snapshot. */
  untracked: string[];
  excluded: Array<{ path: string; reason: string }>;
  bytes: number;
};

export type CapturedSource = { snapshot: SourceSnapshot; archive: Buffer };

function git(cwd: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-c", "core.quotePath=false", ...args],
      {
        cwd,
        encoding: "buffer",
        maxBuffer: 64 * 1024 * 1024,
        timeout: 60_000,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
      },
      (error, stdout) =>
        // Git errors can echo file contents or credential-bearing URLs.
        error ? reject(new Error(`git ${args[0]} failed in the source checkout`)) : resolve(stdout),
    );
  });
}

/**
 * The repository name for a checkout, sent as a sandbox's `gitterm_repo` label: from the
 * `origin` URL, else the main checkout's folder (so linked worktrees share it), else `dir`'s.
 */
export async function checkoutName(dir: string): Promise<string | null> {
  const output = async (args: string[]) =>
    (await git(dir, args).catch(() => Buffer.alloc(0))).toString("utf8").trim();
  const remote = repositoryName(await output(["remote", "get-url", "origin"]));
  if (remote) return remote;
  const common = await output(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (common)
    return path.basename(
      path.basename(common) === ".git" ? path.dirname(common) : common.replace(/\.git$/, ""),
    );
  return path.basename(path.resolve(dir)) || null;
}

/**
 * Runs `task` over `items`, at most `limit` at a time, and returns the results in item order.
 * After a failure nothing new starts, and it rejects once the tasks in flight have settled.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  const errors: unknown[] = [];
  let next = 0;
  const worker = async () => {
    while (!errors.length && next < items.length) {
      const index = next++;
      try {
        results[index] = await task(items[index]!);
      } catch (error) {
        errors.push(error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (errors.length) throw errors[0];
  return results;
}

const nulList = (buffer: Buffer) => buffer.toString("utf8").split("\0").filter(Boolean);

export function safeRelativePath(file: string): boolean {
  return (
    Boolean(file) &&
    !["\\", "\0", "\n", "\r"].some((character) => file.includes(character)) &&
    !path.posix.isAbsolute(file) &&
    file
      .split("/")
      .every(
        (part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git",
      )
  );
}

export function sensitivePath(file: string): boolean {
  return /(^|\/)(\.env($|\.(?!(?:[^/]*\.)?(?:example|sample|template)$))|\.npmrc$|\.netrc$|\.pypirc$|id_(rsa|ed25519|ecdsa)($|\.)|credentials(?:\.json)?$)|\.(pem|p12|pfx|key)$/i.test(
    file,
  );
}

/**
 * A PEM private key: the header, a real or escaped (JSON) line break, optional PEM headers, then
 * key data. Code that merely mentions the header, like a key detector, has no key data after it.
 */
const PRIVATE_KEY =
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----(?:\r?\n|(?:\\r)?\\n)(?:[A-Za-z-]+: [^\r\n]*(?:\r?\n|(?:\\r)?\\n))*(?:\r?\n|(?:\\r)?\\n)?[A-Za-z0-9+/]{16}/;

/** `*` stays within a path segment, `**` crosses segments. A pattern without `/` matches any basename. */
export function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\/?/g, "\0")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replaceAll("\0", ".*");
  return new RegExp(glob.includes("/") ? `^${escaped}$` : `(^|/)${escaped}$`);
}

/** Files read and hashed at once. */
const READ_CONCURRENCY = 16;

export async function captureSource(
  directory: string,
  options: { exclude?: string[]; maxBytes?: number } = {},
): Promise<CapturedSource> {
  let root: string;
  try {
    root = await realpath(
      (await git(directory, ["rev-parse", "--show-toplevel"])).toString().trim(),
    );
  } catch {
    throw new Error("Sandbox sync needs a Git checkout so ignored files can be excluded.");
  }
  // Independent reads of one index. `--stage` lists every tracked path with its mode and stage.
  const [staged, head, deletedPaths, modifiedPaths, untracked] = await Promise.all([
    git(root, ["ls-files", "--stage", "-z"]).then((output) =>
      nulList(output).map((entry) => {
        const tab = entry.indexOf("\t");
        const [mode, , stage] = entry.slice(0, tab).split(" ");
        return { mode, stage, path: entry.slice(tab + 1) };
      }),
    ),
    git(root, ["rev-parse", "--verify", "-q", "HEAD"])
      .then((value) => value.toString().trim())
      .catch(() => null),
    git(root, ["ls-files", "-z", "--deleted"]).then(nulList),
    git(root, ["ls-files", "-z", "--modified"]).then(nulList),
    git(root, ["ls-files", "-z", "--others", "--exclude-standard"]).then(nulList),
  ]);
  // Only an unresolved conflict has entries above stage 0.
  if (staged.some((entry) => entry.stage !== "0"))
    throw new Error("Resolve merge conflicts before syncing to a sandbox.");
  // Gitlinks are skipped without reading whatever is at their paths.
  const gitlinks = new Set(
    staged.filter((entry) => entry.mode === "160000").map((entry) => entry.path),
  );
  const tracked = staged.map((entry) => entry.path);
  const deleted = new Set(deletedPaths.filter((file) => !gitlinks.has(file)));
  const modified = modifiedPaths.filter((file) => !deleted.has(file));
  const exclude = (options.exclude ?? []).map(globToRegExp);
  const maxBytes = options.maxBytes ?? MAX_SOURCE_BYTES;

  /** Why a path is left out without looking at the file, if it is. */
  const pathExclusion = (file: string) => {
    if (gitlinks.has(file)) return "submodule (not synced)";
    if (!safeRelativePath(file)) return "unsupported path";
    if (sensitivePath(file)) return "secret-like file name";
    if (exclude.some((pattern) => pattern.test(file))) return "excluded by configuration";
    return null;
  };
  const candidates = [...new Set([...tracked.filter((file) => !deleted.has(file)), ...untracked])]
    // Byte order matches `LC_ALL=C sort` in the sandbox.
    .toSorted((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    .map((file) => ({ file, reason: pathExclusion(file) }));

  // A checkout within the limit is read in parallel. One over it is read in order, so it stops
  // at the first file past the limit, and files with key material before that don't count.
  const sizes = await mapLimit(candidates, READ_CONCURRENCY, async ({ file, reason }) => {
    const info = reason ? null : await lstat(path.join(root, file)).catch(() => null);
    return info?.isFile() ? info.size : 0;
  });
  const total = sizes.reduce((sum, size) => sum + size, 0);
  let bytes = 0;
  type Captured = { file: SnapshotFile; entry: TarEntry } | { path: string; reason: string } | null;
  const captured = await mapLimit(
    candidates,
    total > maxBytes ? 1 : READ_CONCURRENCY,
    async ({ file, reason }): Promise<Captured> => {
      if (reason) return { path: file, reason };
      const full = path.join(root, file);
      const info = await lstat(full).catch(() => null);
      if (!info) return null;
      if (info.isSymbolicLink()) {
        const target = await readlink(full);
        return {
          file: {
            path: file,
            kind: "symlink",
            size: 0,
            sha256: createHash("sha256").update(target).digest("hex"),
          },
          entry: { path: file, type: "symlink", target },
        };
      }
      if (!info.isFile()) return { path: file, reason: "not a regular file" };
      bytes += info.size;
      if (bytes > maxBytes)
        throw new Error(
          `Source exceeds the ${Math.round(maxBytes / 1024 / 1024)} MiB sandbox sync limit. Exclude build output or large files, or raise "maxSourceMiB" in the sandbox settings (up to ${MAX_SOURCE_LIMIT_MIB} MiB); the agent cannot change it.`,
        );
      // Hash and archive the same bytes so the manifest describes exactly what is uploaded.
      const data = await readFile(full);
      if (PRIVATE_KEY.test(data.subarray(0, 4 * 1024 * 1024).toString("latin1"))) {
        bytes -= info.size;
        return { path: file, reason: "contains private key material" };
      }
      const executable = Boolean(info.mode & 0o111);
      return {
        file: {
          path: file,
          kind: executable ? "executable" : "file",
          size: data.byteLength,
          sha256: createHash("sha256").update(data).digest("hex"),
        },
        entry: { path: file, type: "file", data, executable },
      };
    },
  );
  const files: SnapshotFile[] = [];
  const entries: TarEntry[] = [];
  const excluded: SourceSnapshot["excluded"] = [];
  for (const item of captured) {
    if (!item) continue;
    if ("reason" in item) excluded.push(item);
    else {
      files.push(item.file);
      entries.push(item.entry);
    }
  }

  const digest = createHash("sha256").update(manifestText(files)).digest("hex");
  const included = new Set(files.map((file) => file.path));
  return {
    snapshot: {
      id: `snap_${digest.slice(0, 16)}`,
      digest,
      root,
      head,
      files,
      deleted: [...deleted].toSorted(),
      modified: modified.filter((file) => included.has(file)),
      untracked: untracked.filter((file) => included.has(file)),
      excluded,
      bytes,
    },
    archive: createTarGz(entries),
  };
}

function manifestText(files: SnapshotFile[]): string {
  return files.map((file) => `${file.kind} ${file.sha256} ${file.path}\n`).join("");
}

const q = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

/**
 * Makes the sandbox project directory match the snapshot: files from the previous
 * snapshot that are absent now are deleted, every snapshot file is written, and each
 * regular file is checked against its sha256 before success is reported. Ignored build
 * output (e.g. node_modules) that was never part of a snapshot is left in place.
 *
 * One write and one command, since each is a provider round trip. Both checks stay: the first
 * keeps a damaged upload out of the project, the second covers the copy into it.
 */
export async function uploadSource(
  backend: SandboxBackend,
  sandboxId: string,
  captured: CapturedSource,
): Promise<{ verified: true; digest: string }> {
  const { snapshot, archive } = captured;
  const STATE_DIR = stateDir(backend.home);
  const PROJECT_DIR = projectDir(backend.home);
  // Per upload, so two clients syncing the same snapshot never share staging files.
  const name = `${snapshot.id}-${randomBytes(4).toString("hex")}`;
  const base = `${STATE_DIR}/${name}`;
  // In the home directory, which exists before any command ran: not every provider creates a
  // written file's missing parents.
  const upload = `${backend.home}/.gitterm-${name}.tgz`;
  const list = snapshot.files.map((file) => `${file.path}\n`).join("");
  const sums = snapshot.files
    .filter((file) => file.kind !== "symlink")
    .map((file) => `${file.sha256}  ${file.path}\n`)
    .join("");
  // The lists follow the archive and are cut off by length, so they are never extracted.
  const listGz = gzipSync(list);
  const sumsGz = gzipSync(sums);
  await backend.writeFile(sandboxId, upload, Buffer.concat([archive, listGz, sumsGz]));
  const result = await backend.run(
    sandboxId,
    [
      "set -eu",
      "export LC_ALL=C",
      `U=${q(upload)}; B=${q(base)}; P=${q(PROJECT_DIR)}; S=${q(STATE_DIR)}`,
      // Staging files are removed whether the upload succeeds or fails.
      'trap \'rm -rf "$U" "$B.stage" "$B.sha256" "$B.files"\' EXIT',
      'mkdir -p "$S" "$P"; mkdir "$B.stage"',
      // `m`: a file is as new as its upload, so tools that compare dates (cargo, make) rebuild it.
      `head -c ${archive.byteLength} "$U" | tar --no-same-owner -xzmf - -C "$B.stage"`,
      `tail -c ${listGz.byteLength + sumsGz.byteLength} "$U" | head -c ${listGz.byteLength} | gzip -dc > "$B.files"`,
      `tail -c ${sumsGz.byteLength} "$U" | gzip -dc > "$B.sha256"`,
      'for f in "$B.stage"/gitterm-pax/*; do [ -e "$f" ] || break; echo "unexpected pax placeholder" >&2; exit 4; done',
      // sha256sum rejects an empty list, which an empty checkout produces.
      'verify() { [ ! -s "$B.sha256" ] || (cd "$1" && sha256sum -c --quiet --strict "$B.sha256"); }',
      'verify "$B.stage" || { echo "staged files failed verification" >&2; exit 5; }',
      // One upload publishes at a time, so concurrent syncs never mix two snapshots.
      // mkdir is atomic everywhere; a lock left by a killed upload expires after 5 minutes.
      'L="$S/publish.lock"; n=0',
      'until mkdir "$L" 2>/dev/null; do',
      '  if [ -n "$(find "$L" -maxdepth 0 -mmin +5 2>/dev/null)" ]; then rm -rf "$L"; continue; fi',
      '  n=$((n + 1)); [ "$n" -lt 450 ] || { echo "another sync is still publishing" >&2; exit 7; }',
      "  sleep 0.2",
      "done",
      'trap \'rm -rf "$U" "$B.stage" "$B.sha256" "$B.files" "$L"\' EXIT',
      'sort -o "$B.files" "$B.files"',
      'if [ -f "$S/current.files" ]; then comm -23 "$S/current.files" "$B.files" | while IFS= read -r f; do rm -f -- "$P/$f"; done; fi',
      // A directory that is now a file (or symlink) cannot be copied over.
      'while IFS= read -r f; do if [ -d "$P/$f" ] && [ ! -L "$P/$f" ]; then rm -rf -- "$P/$f"; fi; done < "$B.files"',
      'cp -a "$B.stage/." "$P/"',
      'verify "$P" || { echo "project files failed verification" >&2; exit 6; }',
      'mv "$B.files" "$S/current.files"',
      `printf %s ${q(snapshot.digest)} > "$S/current.digest"`,
      "echo GITTERM_SOURCE_VERIFIED",
    ].join("\n"),
    { timeoutMs: 120_000 },
  );
  if (result.exitCode !== 0 || !result.stdout.includes("GITTERM_SOURCE_VERIFIED"))
    throw new Error(
      `Source upload failed verification in the sandbox (exit ${result.exitCode}). ${result.stderr.trim().slice(-300)}`,
    );
  return { verified: true, digest: snapshot.digest };
}
