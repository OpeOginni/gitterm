import { afterAll, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SandboxBackend } from "./backend";
import { captureSource, uploadSource } from "./source";

const work = await mkdtemp(path.join(tmpdir(), "gitterm-git-sync-"));
afterAll(() => rm(work, { recursive: true, force: true }));
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    stdio: "pipe",
  })
    .toString()
    .trim();

// A repository with a pushed commit that includes a file sync must never send.
const origin = path.join(work, "origin.git");
const seed = path.join(work, "seed");
await mkdir(seed);
git(seed, "init", "-q", "-b", "main");
await writeFile(path.join(seed, "a.txt"), "pushed\n");
await writeFile(path.join(seed, "keep.txt"), "pushed\n");
await writeFile(path.join(seed, "big.bin"), Buffer.alloc(200_000, 7));
await writeFile(path.join(seed, ".env"), "SECRET=committed-by-mistake\n");
git(seed, "add", "-A");
git(seed, "commit", "-qm", "base");
git(work, "clone", "-q", "--bare", seed, origin);

// The local checkout: one unpushed commit, an edit, a deletion, and an untracked file.
const repo = path.join(work, "repo");
git(work, "clone", "-q", origin, repo);
git(repo, "remote", "set-url", "origin", "git@github.com:owner/repo.git");
await writeFile(path.join(repo, "a.txt"), "local edit\n");
await writeFile(path.join(repo, "committed.txt"), "unpushed\n");
git(repo, "add", "committed.txt");
git(repo, "commit", "-qm", "local");
await rm(path.join(repo, "keep.txt"));
await writeFile(path.join(repo, "new.txt"), "untracked\n");

/** A sandbox on this machine. */
function localBackend() {
  const home = path.join(work, `home-${Math.random().toString(16).slice(2)}`);
  const uploads: string[][] = [];
  const calls: string[] = [];
  let fetched = false;
  const backend = {
    identity: { mode: "direct", provider: "e2b", account: "test" },
    home,
    async run(_id: string, command: string) {
      if (command.includes("git fetch") || command.includes("git -C ")) {
        fetched = true;
        throw new Error("Sync must not run Git in the sandbox");
      }
      calls.push("run");
      const result = spawnSync("bash", ["-c", command], { timeout: 30_000 });
      return {
        exitCode: result.status ?? 1,
        stdout: `${result.stdout}`,
        stderr: `${result.stderr}`,
      };
    },
    async writeFile(_id: string, file: string, data: Uint8Array) {
      calls.push("write");
      if (file.endsWith(".tgz")) uploads.push(tarNames(data));
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, data);
    },
  } as unknown as SandboxBackend;
  return { backend, home, uploads, calls, fetched: () => fetched };
}

const tarNames = (archive: Uint8Array) => {
  try {
    return execFileSync("tar", ["-tz"], { input: archive, stdio: ["pipe", "pipe", "pipe"] })
      .toString()
      .trim()
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
};

function runAsync(command: string) {
  return new Promise<{ exitCode: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn("bash", ["-c", command], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
  });
}

async function projectFiles(home: string) {
  const dir = path.join(home, "project");
  return Object.fromEntries(
    await Promise.all(
      (await readdir(dir))
        .toSorted()
        .map(async (name) => [name, await readFile(path.join(dir, name), "utf8")]),
    ),
  );
}

test("sync uploads only locally filtered files without fetching the GitHub commit", async () => {
  const captured = await captureSource(repo);
  const { backend, home, uploads, calls, fetched } = localBackend();
  expect(await uploadSource(backend, "sbx", captured)).toEqual({
    verified: true,
    digest: captured.snapshot.digest,
  });
  expect(fetched()).toBe(false);
  expect(calls).toEqual(["write", "run"]);
  // The upload itself is gone.
  expect((await readdir(home)).toSorted()).toEqual([".gitterm", "project"]);
  expect(uploads).toEqual([["a.txt", "big.bin", "committed.txt", "new.txt"]]);
  const files = await projectFiles(home);
  // keep.txt was deleted locally and .env is never synced, though the commit has both.
  expect(Object.keys(files)).toEqual(["a.txt", "big.bin", "committed.txt", "new.txt"]);
  expect(files["a.txt"]).toBe("local edit\n");
  expect((await readdir(path.join(home, ".gitterm/source"))).toSorted()).toEqual([
    "current.digest",
    "current.files",
    "current.manifest",
  ]);
});

test("a damaged upload leaves the project and its last snapshot as they were", async () => {
  const captured = await captureSource(repo);
  const { backend, home } = localBackend();
  await uploadSource(backend, "sbx", captured);
  const before = await projectFiles(home);
  // The archive holds something other than what the snapshot lists.
  const [first, ...rest] = captured.snapshot.files;
  const damaged = {
    ...captured,
    snapshot: {
      ...captured.snapshot,
      digest: "damaged",
      files: [{ ...first!, sha256: "0".repeat(64) }, ...rest],
    },
  };
  await expect(uploadSource(backend, "sbx", damaged)).rejects.toThrow(/exit 5.*staged files/s);
  // Cut short on the way.
  const cut = {
    ...backend,
    writeFile: (_id: string, file: string, data: Uint8Array) =>
      writeFile(file, data.subarray(0, data.byteLength - 20)),
  };
  await expect(uploadSource(cut, "sbx", captured)).rejects.toThrow(/failed verification/);
  expect(await projectFiles(home)).toEqual(before);
  expect(await readFile(path.join(home, ".gitterm/source/current.digest"), "utf8")).toBe(
    captured.snapshot.digest,
  );
  expect((await readdir(home)).toSorted()).toEqual([".gitterm", "project"]);
  expect((await readdir(path.join(home, ".gitterm/source"))).toSorted()).toEqual([
    "current.digest",
    "current.files",
    "current.manifest",
  ]);
});

async function makeTempRepo(files: Record<string, string>) {
  const dir = await mkdtemp(path.join(work, "delta-"));
  git(dir, "init", "-q", "-b", "main");
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return dir;
}

test("delta sync: unchanged skips upload, sandbox edits are put back, deletes disappear, file-to-folder works", async () => {
  const dir = await makeTempRepo({
    "keep.txt": "keep\n",
    "edit.txt": "v1\n",
    "gone.txt": "bye\n",
    morph: "was a file\n",
  });
  const { backend, home, uploads, calls } = localBackend();
  const base = await captureSource(dir);
  await uploadSource(backend, "sbx", base);

  // Nothing changed: verifies without uploading any file.
  calls.length = 0;
  uploads.length = 0;
  await uploadSource(backend, "sbx", await captureSource(dir), base.snapshot);
  expect(calls).toEqual(["run"]);

  // A file changed inside the sandbox is put back via automatic full fallback.
  await writeFile(path.join(home, "project", "keep.txt"), "tampered in sandbox\n");
  calls.length = 0;
  await uploadSource(backend, "sbx", await captureSource(dir), base.snapshot);
  expect(await readFile(path.join(home, "project", "keep.txt"), "utf8")).toBe("keep\n");
  expect(calls).toEqual(["run", "write", "run"]);

  // One file edited locally: only that file is uploaded. It is newer than anything built before
  // it, so cargo and make rebuild it, and the others keep their time, so nothing else is.
  const modified = async (name: string) => (await stat(path.join(home, "project", name))).mtimeMs;
  const [built, kept] = [Date.now(), await modified("keep.txt")];
  await Bun.sleep(20);
  await writeFile(path.join(dir, "edit.txt"), "v2\n");
  const edited = await captureSource(dir);
  uploads.length = 0;
  await uploadSource(backend, "sbx", edited, base.snapshot);
  expect(uploads).toEqual([["edit.txt"]]);
  expect(await modified("edit.txt")).toBeGreaterThan(built - 1_000);
  expect(await modified("keep.txt")).toBe(kept);
  expect(await readFile(path.join(home, "project", "edit.txt"), "utf8")).toBe("v2\n");

  // A deleted file disappears without re-uploading untouched files.
  await rm(path.join(dir, "gone.txt"));
  const deleted = await captureSource(dir);
  uploads.length = 0;
  await uploadSource(backend, "sbx", deleted, edited.snapshot);
  expect(uploads).toEqual([[]]);
  expect(existsSync(path.join(home, "project", "gone.txt"))).toBe(false);

  // A file that became a folder works.
  await rm(path.join(dir, "morph"));
  await mkdir(path.join(dir, "morph"));
  await writeFile(path.join(dir, "morph", "child.txt"), "now in folder\n");
  const morphed = await captureSource(dir);
  await uploadSource(backend, "sbx", morphed, deleted.snapshot);
  expect(await readFile(path.join(home, "project", "morph", "child.txt"), "utf8")).toBe(
    "now in folder\n",
  );
});

test("a file whose kind changed in the sandbox is put back, whether or not anything is sent", async () => {
  const dir = await makeTempRepo({
    "plain file.txt": "plain\n",
    "run.sh": "#!/bin/sh\n",
    "edit.txt": "0\n",
    "outer/inner/deep.txt": "deep\n",
  });
  await chmod(path.join(dir, "run.sh"), 0o755);
  await symlink("plain file.txt", path.join(dir, "link"));
  const { backend, home, calls } = localBackend();
  const project = (name: string) => path.join(home, "project", name);
  let base = await captureSource(dir);
  await uploadSource(backend, "sbx", base);

  const changes: Record<string, () => Promise<void>> = {
    "file to executable": () => chmod(project("plain file.txt"), 0o755),
    "executable to file": () => chmod(project("run.sh"), 0o644),
    "file to link with the same content": async () => {
      await rename(project("plain file.txt"), path.join(home, "moved"));
      await symlink(path.join(home, "moved"), project("plain file.txt"));
    },
    "link to file with the same content": async () => {
      await rm(project("link"));
      await writeFile(project("link"), "plain\n");
    },
    "folder to link with the same content": async () => {
      await rename(project("outer"), path.join(home, "moved-outer"));
      await symlink(path.join(home, "moved-outer"), project("outer"));
    },
    "nested folder to link with the same content": async () => {
      await rename(project("outer/inner"), path.join(home, "moved-inner"));
      await symlink(path.join(home, "moved-inner"), project("outer/inner"));
    },
    "file to named pipe": async () => {
      await rm(project("plain file.txt"));
      execFileSync("mkfifo", [project("plain file.txt")]);
    },
  };
  let edits = 0;
  for (const [change, apply] of Object.entries(changes))
    for (const edited of [false, true]) {
      await rm(path.join(home, "moved-outer"), { recursive: true, force: true });
      await rm(path.join(home, "moved-inner"), { recursive: true, force: true });
      await apply();
      if (edited) await writeFile(path.join(dir, "edit.txt"), `${++edits}\n`);
      const next = await captureSource(dir);
      calls.length = 0;
      await uploadSource(backend, "sbx", next, base.snapshot);
      base = next;
      expect([change, calls]).toEqual([
        change,
        edited ? ["write", "run", "write", "run"] : ["run", "write", "run"],
      ]);
      const plain = await lstat(project("plain file.txt"));
      expect([change, plain.isFile(), plain.mode & 0o111]).toEqual([change, true, 0]);
      expect([change, (await lstat(project("run.sh"))).mode & 0o100]).toEqual([change, 0o100]);
      expect([change, (await lstat(project("link"))).isSymbolicLink()]).toEqual([change, true]);
      for (const folder of ["outer", "outer/inner"])
        expect([change, (await lstat(project(folder))).isDirectory()]).toEqual([change, true]);
      expect(await readFile(project("outer/inner/deep.txt"), "utf8")).toBe("deep\n");
    }

  // Put back once, it is not sent again.
  calls.length = 0;
  await uploadSource(backend, "sbx", base, base.snapshot);
  expect(calls).toEqual(["run"]);
}, 60_000);

test("a sync never changes what a link in the sandbox points to", async () => {
  const dir = await makeTempRepo({
    "edit.txt": "0\n",
    "outer/inner/edit.txt": "0\n",
    "outer/inner/gone.txt": "gone\n",
    "outer/inner/keep.txt": "keep\n",
  });
  const local = (name: string) => path.join(dir, name);
  const base = await captureSource(dir);
  await writeFile(local("outer/inner/edit.txt"), "1\n");
  const edited = await captureSource(dir);
  await writeFile(local("outer/inner/edit.txt"), "0\n");
  await rm(local("outer/inner/gone.txt"));
  const deleted = await captureSource(dir);

  for (const next of [edited, deleted])
    for (const known of [base.snapshot, undefined])
      for (const folder of ["outer", "outer/inner"]) {
        const { backend, home } = localBackend();
        await uploadSource(backend, "sbx", base);
        const outside = path.join(home, "outside");
        const inner = folder === "outer" ? path.join(outside, "inner") : outside;
        await rename(path.join(home, "project", folder), outside);
        await symlink(outside, path.join(home, "project", folder));
        // A link further down must survive too, not only the files.
        await rm(path.join(inner, "edit.txt"));
        await symlink("keep.txt", path.join(inner, "edit.txt"));
        if (folder === "outer") {
          await rename(inner, path.join(home, "deeper"));
          await symlink(path.join(home, "deeper"), inner);
        }

        await uploadSource(backend, "sbx", next, known);

        if (folder === "outer") expect((await lstat(inner)).isSymbolicLink()).toBe(true);
        expect((await readdir(inner)).toSorted()).toEqual(["edit.txt", "gone.txt", "keep.txt"]);
        expect((await lstat(path.join(inner, "edit.txt"))).isSymbolicLink()).toBe(true);
        expect(await readFile(path.join(inner, "gone.txt"), "utf8")).toBe("gone\n");
        expect(await readFile(path.join(inner, "keep.txt"), "utf8")).toBe("keep\n");
        const project = path.join(home, "project/outer/inner");
        expect((await lstat(path.join(home, "project", folder))).isDirectory()).toBe(true);
        expect(await readFile(path.join(project, "edit.txt"), "utf8")).toBe(
          next === edited ? "1\n" : "0\n",
        );
        expect(existsSync(path.join(project, "gone.txt"))).toBe(next === edited);
      }

  // A linked project folder is refused, whether all, some or no files would be sent.
  const { backend, home } = localBackend();
  await uploadSource(backend, "sbx", base);
  await rename(path.join(home, "project"), path.join(home, "outside"));
  await symlink(path.join(home, "outside"), path.join(home, "project"));
  for (const [next, known] of [
    [deleted, undefined],
    [deleted, base.snapshot],
    [base, base.snapshot],
  ] as const)
    await expect(uploadSource(backend, "sbx", next, known)).rejects.toThrow(/exit 8.*symlink/s);
  expect(await readFile(path.join(home, "outside/outer/inner/gone.txt"), "utf8")).toBe("gone\n");
  expect((await readdir(home)).toSorted()).toEqual([".gitterm", "outside", "project"]);
}, 60_000);

test("two concurrent delta syncs from the same base end in one consistent snapshot", async () => {
  const dir = await makeTempRepo({ "shared.txt": "base\n" });
  const home = path.join(work, `concurrent-${Math.random().toString(16).slice(2)}`);
  const asyncBackend = {
    identity: { mode: "direct", provider: "e2b", account: "test" },
    home,
    run: (_id: string, command: string) => runAsync(command),
    async writeFile(_id: string, file: string, data: Uint8Array) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, data);
    },
  } as unknown as SandboxBackend;

  const base = await captureSource(dir);
  await uploadSource(asyncBackend, "sbx", base);

  await writeFile(path.join(dir, "shared.txt"), "a\n");
  await writeFile(path.join(dir, "a.txt"), "a\n");
  const snapA = await captureSource(dir);
  await rm(path.join(dir, "a.txt"));

  await writeFile(path.join(dir, "shared.txt"), "b\n");
  await writeFile(path.join(dir, "b.txt"), "b\n");
  const snapB = await captureSource(dir);

  await Promise.all([
    uploadSource(asyncBackend, "sbx", snapA, base.snapshot),
    uploadSource(asyncBackend, "sbx", snapB, base.snapshot),
  ]);
  const digest = await readFile(path.join(home, ".gitterm/source/current.digest"), "utf8");
  const winner = digest === snapA.snapshot.digest ? "a" : "b";
  expect(digest).toBe(winner === "a" ? snapA.snapshot.digest : snapB.snapshot.digest);
  const files = await projectFiles(home);
  expect(files).toEqual({ "shared.txt": `${winner}\n`, [`${winner}.txt`]: `${winner}\n` });
});

test("a killed upload cannot leave a mixed project that counts as verified", async () => {
  const dir = await makeTempRepo({ "a.txt": "v1\n" });
  const { backend, home } = localBackend();
  const v1 = await captureSource(dir);
  await uploadSource(backend, "sbx", v1);

  await writeFile(path.join(dir, "a.txt"), "v2\n");
  await writeFile(path.join(dir, "extra.txt"), "from killed upload\n");
  const v2 = await captureSource(dir);

  // Intercept the publish script right after cp -a into $P and kill it before completion.
  const killedBackend = {
    ...backend,
    run(id: string, command: string) {
      const injected = command.replace(
        'cp -a "$B.stage/." "$P/"',
        'cp -a "$B.stage/." "$P/"\nexit 137',
      );
      return backend.run(id, injected);
    },
  } as SandboxBackend;
  await expect(uploadSource(killedBackend, "sbx", v2, v1.snapshot)).rejects.toThrow(
    /failed verification/,
  );

  // current.digest was cleared before mutating $P, so the mixed tree cannot count as verified.
  expect(existsSync(path.join(home, ".gitterm/source/current.digest"))).toBe(false);

  // Neither the next snapshot nor the old one builds on the mixed tree.
  await rm(path.join(dir, "extra.txt"));
  await writeFile(path.join(dir, "b.txt"), "v3\n");
  const v3 = await captureSource(dir);
  await uploadSource(backend, "sbx", v3, v1.snapshot);
  expect(await projectFiles(home)).toEqual({ "a.txt": "v2\n", "b.txt": "v3\n" });
  await uploadSource(backend, "sbx", v1, v1.snapshot);
  expect(await projectFiles(home)).toEqual({ "a.txt": "v1\n" });
});
