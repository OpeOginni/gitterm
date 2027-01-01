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

export type CapturedSource = {
  snapshot: SourceSnapshot;
  archive: Buffer;
  /** Captured tar entries, used to build delta archives without compressing the full tree. */
  entries?: TarEntry[];
};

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
  let cachedArchive: Buffer | undefined;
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
    entries,
    get archive() {
      return (cachedArchive ??= createTarGz(entries));
    },
  };
}

function manifestText(files: SnapshotFile[]): string {
  return files.map((file) => `${file.kind} ${file.sha256} ${file.path}\n`).join("");
}

const q = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

const SYNC_HELPERS = [
  "sha_of() { sha256sum \"$1\" | awk '{print $1}'; }",
  "verify_manifest() {",
  "  _d=$1; _m=$2",
  // Before hashing, which follows links, ignores modes and would wait forever on a named pipe.
  '  parents | none_match "! -type d" || return 1',
  '  paths_of executable | none_match "! -type f -o ! -perm -100" || return 1',
  '  paths_of file | none_match "! -type f -o -perm -100 -o -perm -010 -o -perm -001" || return 1',
  '  awk \'$1 != "symlink" { p = $0; sub(/^[^ ]+ [^ ]+ /, "", p); print $2 "  " p }\' "$_m" > "$B.sha256"',
  '  [ ! -s "$B.sha256" ] || (cd "$_d" && sha256sum -c --quiet --strict "$B.sha256") || return 1',
  '  awk \'$1 == "symlink" { p = $0; sub(/^[^ ]+ [^ ]+ /, "", p); print $2 " " p }\' "$_m" > "$B.links"',
  "  while IFS= read -r _line; do",
  "    _want=${_line%% *}; _p=${_line#* }",
  '    [ -L "$_d/$_p" ] || return 1',
  '    _got=$(printf %s "$(readlink -- "$_d/$_p")" | sha256sum | awk \'{print $1}\')',
  '    [ "$_got" = "$_want" ] || return 1',
  '  done < "$B.links"',
  "}",
  // Whether none of the paths on stdin match a `find` expression. Checks many per process.
  "none_match() {",
  '  tr "\\n" "\\0" > "$B.kind"',
  '  [ -s "$B.kind" ] || return 0',
  `  _wrong=$(cd "$_d" && xargs -0 sh -c 'find "$@" -maxdepth 0 \\( '"$1"' \\)' sh < "$B.kind") && [ -z "$_wrong" ]`,
  "}",
  "paths_of() {",
  '  awk -v kind="$1" \'$1 == kind { p = $0; sub(/^[^ ]+ [^ ]+ /, "", p); print "./" p }\' "$_m"',
  "}",
  "parents() {",
  '  awk \'{ p = $0; sub(/^[^ ]+ [^ ]+ /, "", p); while (sub(/\\/[^\\/]*$/, "", p) && !(p in seen)) { seen[p] = 1; print "./" p } }\' "$_m"',
  "}",
  // From the top down, so nothing below a linked folder is looked up, removed or written through it.
  "real_parents() {",
  "  _at=$P; _rest=$1",
  '  while case "$_rest" in */*) true ;; *) false ;; esac; do',
  "    _at=$_at/${_rest%%/*}; _rest=${_rest#*/}",
  '    if [ -L "$_at" ] || { [ -e "$_at" ] && [ ! -d "$_at" ]; }; then rm -f -- "$_at"; fi',
  "  done",
  "}",
  "remove_files() {",
  "  while IFS= read -r _f; do",
  '    real_parents "$_f"',
  '    if [ -L "$P/$_f" ] || [ ! -d "$P/$_f" ]; then rm -f -- "$P/$_f"; fi',
  "  done",
  "}",
  "prepare_targets() {",
  "  while IFS= read -r _f; do",
  '    real_parents "$_f"',
  '    if [ -d "$P/$_f" ] && [ ! -L "$P/$_f" ]; then',
  '      rm -rf -- "$P/$_f"',
  '    elif [ -L "$P/$_f" ] || { [ -e "$P/$_f" ] && [ ! -f "$P/$_f" ]; }; then',
  '      rm -f -- "$P/$_f"',
  "    fi",
  '  done < "$1"',
  "}",
  "acquire_lock() {",
  '  L="$S/publish.lock"; n=0',
  // Not `mkdir`: Ubuntu 26.04's lets several processes believe they made the same directory.
  '  until (set -C; : > "$L") 2>/dev/null; do',
  '    if [ -n "$(find "$L" -maxdepth 0 -mmin +5 2>/dev/null)" ]; then rm -rf "$L"; continue; fi',
  '    n=$((n + 1)); [ "$n" -lt 900 ] || { echo "another sync is still publishing" >&2; exit 7; }',
  '    if [ "$n" -lt 20 ]; then sleep 0.05; else sleep 0.2; fi',
  "  done",
  '  trap \'rm -rf "$U" "$B.stage" "$B.sha256" "$B.links" "$B.kind" "$B.files" "$B.old_files" "$B.manifest" "$B.manifest.tmp" "$B.del" "$B.remove" "$B.add" "$B.changed_files" "$L"\' EXIT',
  "}",
].join("\n");

const REJECT_LINKED_PROJECT =
  '[ ! -L "$P" ] || { echo "$P is a symlink, so a sync would change files outside it. Replace it with a folder." >&2; exit 8; }';

const SYNC_TRAP =
  'trap \'rm -rf "$U" "$B.stage" "$B.sha256" "$B.links" "$B.kind" "$B.files" "$B.old_files" "$B.manifest" "$B.manifest.tmp" "$B.del" "$B.remove" "$B.add" "$B.changed_files"\' EXIT';

/**
 * Computes the file delta between `base` and `captured`, or null when a full upload is needed.
 */
function planDelta(
  captured: CapturedSource,
  base: SourceSnapshot | undefined,
):
  | { kind: "verify" }
  | { kind: "delta"; deleted: string[]; changedFiles: SnapshotFile[]; changedEntries: TarEntry[] }
  | null {
  if (!base) return null;
  if (base.digest === captured.snapshot.digest) return { kind: "verify" };
  if (!captured.entries) return null;
  const baseByPath = new Map(base.files.map((file) => [file.path, file]));
  const nextPaths = new Set(captured.snapshot.files.map((file) => file.path));
  const deleted = base.files.filter((file) => !nextPaths.has(file.path)).map((file) => file.path);
  const changedFiles = captured.snapshot.files.filter((file) => {
    const prev = baseByPath.get(file.path);
    return !prev || prev.kind !== file.kind || prev.sha256 !== file.sha256;
  });
  if (changedFiles.length >= captured.snapshot.files.length && captured.snapshot.files.length > 0)
    return null;
  const changedSet = new Set(changedFiles.map((file) => file.path));
  const changedEntries = captured.entries.filter((entry) => changedSet.has(entry.path));
  return { kind: "delta", deleted, changedFiles, changedEntries };
}

const RELEASE_LOCK = ['rm -rf "$L"', SYNC_TRAP].join("\n");

async function uploadFullSource(
  backend: SandboxBackend,
  sandboxId: string,
  captured: CapturedSource,
  afterVerified?: string,
): Promise<{ verified: true; digest: string; stdout?: string }> {
  const { snapshot, archive } = captured;
  const STATE_DIR = stateDir(backend.home);
  const PROJECT_DIR = projectDir(backend.home);
  // Per upload, so two clients syncing the same snapshot never share staging files.
  const name = `${snapshot.id}-${randomBytes(4).toString("hex")}`;
  const base = `${STATE_DIR}/${name}`;
  // In the home directory, which exists before any command ran: not every provider creates a
  // written file's missing parents.
  const upload = `${backend.home}/.gitterm-${name}.tgz`;
  const manifestGz = gzipSync(manifestText(snapshot.files));
  await backend.writeFile(sandboxId, upload, Buffer.concat([archive, manifestGz]));
  const result = await backend.run(
    sandboxId,
    [
      "set -eu",
      "export LC_ALL=C",
      `U=${q(upload)}; B=${q(base)}; P=${q(PROJECT_DIR)}; S=${q(STATE_DIR)}`,
      SYNC_TRAP,
      SYNC_HELPERS,
      REJECT_LINKED_PROJECT,
      'mkdir -p "$S" "$P"; mkdir "$B.stage"',
      // `m`: a file is as new as its upload, so tools that compare dates (cargo, make) rebuild it.
      `head -c ${archive.byteLength} "$U" | tar --no-same-owner -xzmf - -C "$B.stage"`,
      `tail -c ${manifestGz.byteLength} "$U" | gzip -dc > "$B.manifest"`,
      'for f in "$B.stage"/gitterm-pax/*; do [ -e "$f" ] || break; echo "unexpected pax placeholder" >&2; exit 4; done',
      'verify_manifest "$B.stage" "$B.manifest" || { echo "staged files failed verification" >&2; exit 5; }',
      "acquire_lock",
      'awk \'{ p = $0; sub(/^[^ ]+ [^ ]+ /, "", p); print p }\' "$B.manifest" > "$B.files"',
      'if [ -f "$S/current.files" ]; then cp "$S/current.files" "$B.old_files"; sort -u "$B.old_files" "$B.files" > "$S/current.files.tmp" && mv "$S/current.files.tmp" "$S/current.files"; else cp "$B.files" "$S/current.files.tmp" && mv "$S/current.files.tmp" "$S/current.files"; fi',
      // Invalidate the verified digest before mutating the project so a killed upload can never count as verified.
      'rm -f "$S/current.digest"',
      'if [ -f "$B.old_files" ]; then comm -23 "$B.old_files" "$B.files" | remove_files; fi',
      'prepare_targets "$B.files"',
      'cp -a "$B.stage/." "$P/"',
      'verify_manifest "$P" "$B.manifest" || { echo "project files failed verification" >&2; exit 6; }',
      'mv "$B.files" "$S/current.files"',
      'mv "$B.manifest" "$S/current.manifest"',
      `printf %s ${q(snapshot.digest)} > "$S/current.digest.tmp" && mv "$S/current.digest.tmp" "$S/current.digest"`,
      RELEASE_LOCK,
      "echo GITTERM_SOURCE_VERIFIED",
      ...(afterVerified ? [afterVerified] : []),
    ].join("\n"),
    { timeoutMs: 120_000 },
  );
  if (result.exitCode !== 0 || !result.stdout.includes("GITTERM_SOURCE_VERIFIED"))
    throw new Error(
      `Source upload failed verification in the sandbox (exit ${result.exitCode}). ${result.stderr.trim().slice(-300)}`,
    );
  return afterVerified
    ? { verified: true, digest: snapshot.digest, stdout: result.stdout }
    : { verified: true, digest: snapshot.digest };
}

/**
 * Makes the sandbox project directory match the snapshot: files from the previous
 * snapshot that are absent now are deleted, every snapshot file is written, and each
 * regular file is checked against its sha256 before success is reported. Ignored build
 * output (e.g. node_modules) that was never part of a snapshot is left in place.
 *
 * When `base` is given (the last snapshot synced to this sandbox), sends only the changed
 * files and deletes, verifies the whole project against the resulting manifest, and falls
 * back to a full upload on any mismatch.
 */
export async function uploadSource(
  backend: SandboxBackend,
  sandboxId: string,
  captured: CapturedSource,
  base?: SourceSnapshot,
  afterVerified?: string,
): Promise<{ verified: true; digest: string; stdout?: string }> {
  const plan = planDelta(captured, base);
  if (!plan) return uploadFullSource(backend, sandboxId, captured, afterVerified);

  const { snapshot } = captured;
  const STATE_DIR = stateDir(backend.home);
  const PROJECT_DIR = projectDir(backend.home);
  const name = `${snapshot.id}-${randomBytes(4).toString("hex")}`;
  const basePath = `${STATE_DIR}/${name}`;
  const upload = `${backend.home}/.gitterm-${name}.tgz`;

  if (plan.kind === "verify") {
    const result = await backend.run(
      sandboxId,
      [
        "set -eu",
        "export LC_ALL=C",
        `U=${q(upload)}; B=${q(basePath)}; P=${q(PROJECT_DIR)}; S=${q(STATE_DIR)}`,
        SYNC_TRAP,
        SYNC_HELPERS,
        REJECT_LINKED_PROJECT,
        'mkdir -p "$S" "$P"',
        "acquire_lock",
        `if [ ! -f "$S/current.manifest" ] || [ ! -f "$S/current.digest" ] || [ "$(cat "$S/current.digest")" != ${q(snapshot.digest)} ] || [ "$(sha_of "$S/current.manifest")" != ${q(snapshot.digest)} ]; then echo GITTERM_SYNC_MISMATCH; exit 42; fi`,
        'verify_manifest "$P" "$S/current.manifest" || { echo GITTERM_SYNC_MISMATCH; exit 42; }',
        RELEASE_LOCK,
        "echo GITTERM_SOURCE_VERIFIED",
        ...(afterVerified ? [afterVerified] : []),
      ].join("\n"),
      { timeoutMs: 120_000 },
    );
    if (result.exitCode === 0 && result.stdout.includes("GITTERM_SOURCE_VERIFIED"))
      return afterVerified
        ? { verified: true, digest: snapshot.digest, stdout: result.stdout }
        : { verified: true, digest: snapshot.digest };
    if (
      !result.stdout.includes("GITTERM_SOURCE_VERIFIED") &&
      (result.exitCode === 42 || result.stdout.includes("GITTERM_SYNC_MISMATCH"))
    )
      return uploadFullSource(backend, sandboxId, captured, afterVerified);
    throw new Error(
      `Source verification failed in the sandbox (exit ${result.exitCode}). ${result.stderr.trim().slice(-300)}`,
    );
  }

  const deltaArchive = plan.changedEntries.length
    ? createTarGz(plan.changedEntries)
    : Buffer.alloc(0);
  const delGz = gzipSync(plan.deleted.map((p) => `${p}\n`).join(""));
  const removeGz = gzipSync(
    [...plan.deleted, ...plan.changedFiles.map((f) => f.path)].map((p) => `${p}\n`).join(""),
  );
  const addGz = gzipSync(manifestText(plan.changedFiles));
  await backend.writeFile(sandboxId, upload, Buffer.concat([deltaArchive, delGz, removeGz, addGz]));
  const tail1 = delGz.byteLength + removeGz.byteLength + addGz.byteLength;
  const tail2 = removeGz.byteLength + addGz.byteLength;
  const result = await backend.run(
    sandboxId,
    [
      "set -eu",
      "export LC_ALL=C",
      `U=${q(upload)}; B=${q(basePath)}; P=${q(PROJECT_DIR)}; S=${q(STATE_DIR)}`,
      SYNC_TRAP,
      SYNC_HELPERS,
      REJECT_LINKED_PROJECT,
      'mkdir -p "$S" "$P"; mkdir "$B.stage"',
      ...(deltaArchive.byteLength
        ? [
            `head -c ${deltaArchive.byteLength} "$U" | tar --no-same-owner -xzmf - -C "$B.stage"`,
            'for f in "$B.stage"/gitterm-pax/*; do [ -e "$f" ] || break; echo "unexpected pax placeholder" >&2; exit 4; done',
          ]
        : []),
      `tail -c ${tail1} "$U" | head -c ${delGz.byteLength} | gzip -dc > "$B.del"`,
      `tail -c ${tail2} "$U" | head -c ${removeGz.byteLength} | gzip -dc > "$B.remove"`,
      `tail -c ${addGz.byteLength} "$U" | gzip -dc > "$B.add"`,
      'verify_manifest "$B.stage" "$B.add" || { echo "staged files failed verification" >&2; exit 5; }',
      "acquire_lock",
      // Without the digest an earlier sync was cut short, and may have left files of its own.
      'if [ ! -f "$S/current.manifest" ] || [ ! -f "$S/current.digest" ]; then echo GITTERM_SYNC_MISMATCH; exit 42; fi',
      'CUR=$(sha_of "$S/current.manifest")',
      `if [ "$CUR" = ${q(snapshot.digest)} ]; then`,
      '  verify_manifest "$P" "$S/current.manifest" || { echo GITTERM_SYNC_MISMATCH; exit 42; }',
      `  printf %s ${q(snapshot.digest)} > "$S/current.digest.tmp" && mv "$S/current.digest.tmp" "$S/current.digest"`,
      "else",
      `  if [ "$CUR" != ${q(base!.digest)} ]; then echo GITTERM_SYNC_MISMATCH; exit 42; fi`,
      '  awk \'NR == FNR { rm[$0] = 1; next } { p = $0; sub(/^[^ ]+ [^ ]+ /, "", p); if (!(p in rm)) print }\' "$B.remove" "$S/current.manifest" > "$B.manifest.tmp"',
      '  cat "$B.add" >> "$B.manifest.tmp"',
      '  LC_ALL=C sort -t\' \' -k3 "$B.manifest.tmp" > "$B.manifest"',
      `  [ "$(sha_of "$B.manifest")" = ${q(snapshot.digest)} ] || { echo GITTERM_SYNC_MISMATCH; exit 42; }`,
      '  awk \'{ p = $0; sub(/^[^ ]+ [^ ]+ /, "", p); print p }\' "$B.manifest" > "$B.files"',
      '  if [ -f "$S/current.files" ]; then sort -u "$S/current.files" "$B.files" > "$S/current.files.tmp" && mv "$S/current.files.tmp" "$S/current.files"; else cp "$B.files" "$S/current.files.tmp" && mv "$S/current.files.tmp" "$S/current.files"; fi',
      '  rm -f "$S/current.digest"',
      '  remove_files < "$B.del"',
      ...(deltaArchive.byteLength
        ? [
            '  awk \'{ p = $0; sub(/^[^ ]+ [^ ]+ /, "", p); print p }\' "$B.add" > "$B.changed_files"',
            '  prepare_targets "$B.changed_files"',
            '  cp -a "$B.stage/." "$P/"',
          ]
        : []),
      '  verify_manifest "$P" "$B.manifest" || { echo GITTERM_SYNC_MISMATCH; exit 42; }',
      '  mv "$B.files" "$S/current.files"',
      '  mv "$B.manifest" "$S/current.manifest"',
      `  printf %s ${q(snapshot.digest)} > "$S/current.digest.tmp" && mv "$S/current.digest.tmp" "$S/current.digest"`,
      "fi",
      RELEASE_LOCK,
      "echo GITTERM_SOURCE_VERIFIED",
      ...(afterVerified ? [afterVerified] : []),
    ].join("\n"),
    { timeoutMs: 120_000 },
  );
  if (result.exitCode === 0 && result.stdout.includes("GITTERM_SOURCE_VERIFIED"))
    return afterVerified
      ? { verified: true, digest: snapshot.digest, stdout: result.stdout }
      : { verified: true, digest: snapshot.digest };
  if (
    !result.stdout.includes("GITTERM_SOURCE_VERIFIED") &&
    (result.exitCode === 42 || result.stdout.includes("GITTERM_SYNC_MISMATCH"))
  )
    return uploadFullSource(backend, sandboxId, captured, afterVerified);
  throw new Error(
    `Source upload failed verification in the sandbox (exit ${result.exitCode}). ${result.stderr.trim().slice(-300)}`,
  );
}
