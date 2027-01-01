import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyArtifact, ArtifactConflictError } from "./artifacts";
import { createSandboxClient, type SandboxClient } from "./client";
import {
  createDockerSandboxBackend,
  createExecServerDockerBackend,
  dockerAvailable,
} from "./docker-backend.test-helper";
import { captureSource } from "./source";
import { createFileSandboxStore } from "./store";
import type { SandboxRecord } from "./store";

/**
 * Job, sync, preview, and artifact behavior against a real Linux container.
 * Opt in: GITTERM_SANDBOX_DOCKER_TESTS=1 bun test packages/sdk/src/sandbox/docker.test.ts
 */
const enabled = process.env.GITTERM_SANDBOX_DOCKER_TESTS === "1" && (await dockerAvailable());
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
const SENTINEL = `sentinel-${randomBytes(8).toString("hex")}`;

const backends = {
  "docker exec": createDockerSandboxBackend,
  "command server (Railway/AWS path)": createExecServerDockerBackend,
};

for (const [kind, createBackend] of Object.entries(backends))
  describe.skipIf(!enabled)(`sandbox jobs in a Docker container via ${kind}`, () => {
    const run = `test-${randomBytes(4).toString("hex")}`;
    let work: string;
    let repo: string;
    let storeDir: string;
    let client: SandboxClient;
    let sandbox: SandboxRecord;

    beforeAll(async () => {
      work = await mkdtemp(path.join(tmpdir(), "gitterm-sandbox-test-"));
      repo = path.join(work, "repo");
      storeDir = path.join(work, "store");
      execFileSync("mkdir", ["-p", repo]);
      sh(repo, "init", "-q");
      sh(repo, "config", "user.email", "test@example.com");
      sh(repo, "config", "user.name", "Test");
      await writeFile(path.join(repo, "answer.js"), "module.exports = 41;\n");
      await writeFile(
        path.join(repo, "test.js"),
        'const a = require("./answer"); console.log("answer", a); process.exit(a === 42 ? 0 : 1);\n',
      );
      await writeFile(path.join(repo, "removed.txt"), "tracked then deleted\n");
      await writeFile(path.join(repo, ".gitignore"), "node_modules\n");
      sh(repo, "add", ".");
      sh(repo, "commit", "-qm", "init");
      // Uncommitted state: the edit makes the test pass; untracked file, deletion, secret file.
      await writeFile(path.join(repo, "answer.js"), "module.exports = 42;\n");
      await writeFile(path.join(repo, "extra.txt"), "approved untracked\n");
      await rm(path.join(repo, "removed.txt"));
      await writeFile(path.join(repo, ".env"), `TOKEN=${SENTINEL}\n`);

      client = createSandboxClient({
        backend: createBackend("docker-a", run),
        store: createFileSandboxStore(storeDir),
        limits: { maxSandboxes: 2, maxLifetimeMinutes: 30, maxJobMinutes: 5 },
      });
      sandbox = await client.create({
        name: "docker test",
        purpose: "test",
        project: repo,
        lifetimeMinutes: 20,
      });
    }, 120_000);

    afterAll(async () => {
      if (sandbox) await client.destroy(sandbox).catch(() => {});
      if (work) await rm(work, { recursive: true, force: true });
    });

    test("runs the exact local checkout, including uncommitted changes", async () => {
      const captured = await captureSource(repo);
      expect(captured.snapshot.excluded.map((item) => item.path)).toEqual([".env"]);
      expect(captured.snapshot.deleted).toEqual(["removed.txt"]);
      expect(captured.snapshot.untracked).toEqual(["extra.txt"]);
      expect(captured.archive.includes(Buffer.from(SENTINEL))).toBe(false);
      const synced = await client.sync(sandbox, captured);
      expect(synced.verified).toBe(true);

      const result = await client.exec(sandbox, {
        command:
          "node test.js && test -f extra.txt && test ! -e removed.txt && test ! -e .env && cat ~/.gitterm/source/current.digest",
        waitMs: 60_000,
      });
      expect(result.state.status).toBe("succeeded");
      expect(result.log.text).toContain("answer 42");
      expect(result.log.text).toContain(captured.snapshot.digest);
      expect(result.job.snapshotDigest).toBe(captured.snapshot.digest);
    }, 120_000);

    test("a later sync deletes files removed locally", async () => {
      await rm(path.join(repo, "extra.txt"));
      await client.sync(sandbox, await captureSource(repo));
      const result = await client.exec(sandbox, { command: "test ! -e extra.txt", waitMs: 30_000 });
      expect(result.state.status).toBe("succeeded");
    }, 60_000);

    test("a directory replaced by a file syncs, and a file replaced by a folder syncs", async () => {
      await mkdir(path.join(repo, "lib"));
      await writeFile(path.join(repo, "lib", "util.js"), "module.exports = 1;\n");
      await client.sync(sandbox, await captureSource(repo));
      await rm(path.join(repo, "lib"), { recursive: true });
      await writeFile(path.join(repo, "lib"), "now a file\n");
      await client.sync(sandbox, await captureSource(repo));
      const result = await client.exec(sandbox, { command: "cat lib", waitMs: 30_000 });
      expect(result.log.text).toBe("now a file\n");
      // Replace the file back with a folder and verify folded sync+exec restores sandbox edits too.
      await rm(path.join(repo, "lib"));
      await mkdir(path.join(repo, "lib"));
      await writeFile(path.join(repo, "lib", "index.js"), "module.exports = 2;\n");
      await client.exec(sandbox, { command: "echo tampered > answer.js", waitMs: 30_000 });
      const folded = await client.exec(sandbox, {
        source: await captureSource(repo),
        command: "cat lib/index.js && cat answer.js",
        waitMs: 30_000,
      });
      expect(folded.state.status).toBe("succeeded");
      expect(folded.log.text).toBe("module.exports = 2;\nmodule.exports = 42;\n");
      await rm(path.join(repo, "lib"), { recursive: true });
    }, 60_000);

    test("two clients syncing the same checkout at once both succeed", async () => {
      const second = createSandboxClient({
        backend: createBackend("docker-a", run),
        store: createFileSandboxStore(storeDir),
      });
      const captured = await captureSource(repo);
      const results = await Promise.all([
        client.sync(sandbox, captured),
        second.sync(sandbox, captured),
      ]);
      expect(results.map((result) => result.verified)).toEqual([true, true]);
    }, 60_000);

    test("two different snapshots synced at once leave exactly one of them", async () => {
      const second = createSandboxClient({
        backend: createBackend("docker-a", run),
        store: createFileSandboxStore(storeDir),
      });
      const snapshot = async (name: string) => {
        await writeFile(path.join(repo, `${name}-only.txt`), `${name}\n`);
        await writeFile(path.join(repo, "shared.txt"), `${name}\n`);
        const captured = await captureSource(repo);
        await rm(path.join(repo, `${name}-only.txt`));
        return captured;
      };
      const a = await snapshot("a");
      const b = await snapshot("b");
      for (let round = 0; round < 5; round++) {
        await Promise.all([client.sync(sandbox, a), second.sync(sandbox, b)]);
        const state = await client.exec(sandbox, {
          command:
            "ls a-only.txt b-only.txt 2>/dev/null; cat shared.txt ~/.gitterm/source/current.digest",
          waitMs: 30_000,
        });
        const winner = state.log.text.startsWith("a-only.txt") ? a : b;
        const name = winner === a ? "a" : "b";
        expect(state.log.text).toBe(`${name}-only.txt\n${name}\n${winner.snapshot.digest}`);
      }
      await rm(path.join(repo, "shared.txt"));
      await client.sync(sandbox, await captureSource(repo));
    }, 180_000);

    test("a publish lock left by a killed upload expires", async () => {
      await client.exec(sandbox, {
        command:
          "mkdir -p ~/.gitterm/source/publish.lock && touch -d '10 minutes ago' ~/.gitterm/source/publish.lock",
        waitMs: 30_000,
      });
      expect((await client.sync(sandbox, await captureSource(repo))).verified).toBe(true);
    }, 60_000);

    test("an empty, newly initialized checkout syncs", async () => {
      const empty = path.join(work, "empty");
      await mkdir(empty);
      sh(empty, "init", "-q");
      const synced = await client.sync(sandbox, await captureSource(empty));
      expect(synced.verified).toBe(true);
      // Later tests run on the real checkout.
      await client.sync(sandbox, await captureSource(repo));
    }, 60_000);

    test("reports a non-zero exit as a command failure", async () => {
      const result = await client.exec(sandbox, { command: "echo nope; exit 3", waitMs: 30_000 });
      expect(result.state).toMatchObject({ status: "failed", exitCode: 3, processAlive: false });
      expect(result.state.finishedAt).not.toBeNull();
    }, 60_000);

    test("times out and kills the whole process group", async () => {
      const result = await client.exec(sandbox, {
        command: "sh -c 'sleep 300' & sleep 300",
        timeoutMinutes: 0.05,
        waitMs: 30_000,
      });
      expect(result.state.status).toBe("timed_out");
      expect(result.state.processAlive).toBe(false);
    }, 60_000);

    test("bounds oversized output and pages through the rest", async () => {
      const result = await client.exec(sandbox, {
        command: "head -c 2000000 /dev/zero | tr '\\0' 'x'; echo; echo END",
        waitMs: 60_000,
      });
      expect(result.state.status).toBe("succeeded");
      expect(result.log.totalBytes).toBeGreaterThan(2_000_000);
      expect(result.log.text.length).toBeLessThanOrEqual(8 * 1024);
      expect(result.log.text).toContain("END");
      const first = await client.job(sandbox, result.job.id, { offset: 0, limit: 100 });
      expect(first.log.text).toBe("x".repeat(100));
      expect(first.log.nextOffset).toBe(100);
    }, 120_000);

    test("cancels the remote process, and a new client reattaches to saved jobs", async () => {
      const started = await client.exec(sandbox, {
        command: "echo begin; sh -c 'sleep 300' & sleep 300",
      });
      expect(started.state.status).toBe("running");
      expect(started.state.processAlive).toBe(true);

      // Simulates a plugin restart: fresh client, same on-disk records.
      const restarted = createSandboxClient({
        backend: createBackend("docker-a", run),
        store: createFileSandboxStore(storeDir),
      });
      const [listed] = (await restarted.list()).filter((item) => item.id === sandbox.id);
      expect(listed?.jobs[started.job.id]?.status).toBe("running");
      const reattached = await restarted.job(listed!, started.job.id);
      expect(reattached.state).toMatchObject({ status: "running", processAlive: true });
      expect(reattached.log.text).toContain("begin");

      const cancelled = await restarted.cancel(listed!, started.job.id);
      expect(cancelled.state).toMatchObject({ status: "cancelled", processAlive: false });
      const processes = await restarted.exec(listed!, {
        command:
          "ls /proc | grep -E '^[0-9]+$' | while read p; do cat /proc/$p/cmdline 2>/dev/null | tr '\\0' ' '; echo; done | grep -c '^sleep 300' || true",
        waitMs: 30_000,
      });
      expect(processes.log.text.trim()).toBe("0");
    }, 120_000);

    test("serves a private preview and returns a binary artifact with matching hashes", async () => {
      const preview = await client.preview(sandbox, {
        port: 8000,
        command: `node -e 'require("http").createServer((q,r)=>r.end(process.env.PREVIEW_MESSAGE)).listen(8000)'`,
        env: { PREVIEW_MESSAGE: "hello preview" },
        readyTimeoutMs: 30_000,
      });
      expect(preview.ready).toBe(true);
      expect(
        await (await fetch(preview.access.url, { headers: preview.access.headers })).text(),
      ).toBe("hello preview");
      // Behind the command server, a request without the token is rejected.
      if (Object.keys(preview.access.headers).length)
        expect(preview.unauthenticatedStatus).toBe(401);

      const built = await client.exec(sandbox, {
        command: "mkdir -p dist && head -c 300000 /dev/urandom > dist/app.bin",
        waitMs: 30_000,
      });
      expect(built.state.status).toBe("succeeded");
      const artifact = await client.fetchArtifact(sandbox, "dist/app.bin", { jobId: built.job.id });
      expect(artifact.verified).toBe(true);
      expect(
        createHash("sha256")
          .update(await readFile(artifact.localPath))
          .digest("hex"),
      ).toBe(artifact.sha256);
      expect(artifact.localPath.startsWith(repo)).toBe(false);

      const snapshot = (await captureSource(repo)).snapshot;
      await applyArtifact({ artifact, snapshot, target: "dist/app.bin" });
      expect(
        createHash("sha256")
          .update(await readFile(path.join(repo, "dist/app.bin")))
          .digest("hex"),
      ).toBe(artifact.sha256);
      // A local edit after the snapshot makes a second apply stale.
      await writeFile(path.join(repo, "answer.js"), "module.exports = 43;\n");
      await expect(
        applyArtifact({ artifact, snapshot, target: "answer.js" }),
      ).rejects.toBeInstanceOf(ArtifactConflictError);
    }, 120_000);

    test("keeps secret values out of output, records, and the snapshot", async () => {
      const result = await client.exec(sandbox, {
        command: 'echo "value=$API_TOKEN"',
        env: { API_TOKEN: SENTINEL },
        waitMs: 30_000,
      });
      expect(result.log.text).toContain("value=[redacted]");
      expect(result.job.secretNames).toEqual(["API_TOKEN"]);
      for (const file of await readdir(storeDir, { recursive: true, withFileTypes: true }))
        if (file.isFile())
          expect(await readFile(path.join(file.parentPath, file.name), "utf8")).not.toContain(
            SENTINEL,
          );
    }, 60_000);

    test("#2 secrets stay redacted for a fresh client, every page, and the stored log", async () => {
      const secret = `pw-${randomBytes(8).toString("hex")}`;
      const job = await client.exec(sandbox, {
        command: 'echo "first=$TOKEN"; echo "second=$TOKEN"',
        env: { TOKEN: secret },
        waitMs: 30_000,
      });
      expect(job.state.status).toBe("succeeded");
      const fresh = createSandboxClient({
        backend: createBackend("docker-a", run),
        store: createFileSandboxStore(storeDir),
      });
      expect((await fresh.job(sandbox, job.job.id)).log.text).toBe(
        "first=[redacted]\nsecond=[redacted]\n",
      );
      let paged = "";
      for (let offset = 0; offset < job.log.totalBytes; offset += 5)
        paged += (await fresh.job(sandbox, job.job.id, { offset, limit: 5 })).log.text;
      expect(paged).not.toContain(secret.slice(0, 6));
      const raw = await fresh.exec(sandbox, {
        command: `cat ~/.gitterm/jobs/${job.job.id}/output.log`,
        waitMs: 30_000,
      });
      expect(raw.log.text).toContain("first=[redacted]");
    }, 60_000);

    test("#3 multi-line secrets are redacted line by line; short values pass unredacted", async () => {
      const line = `line-${randomBytes(6).toString("hex")}`;
      const key = `-----BEGIN KEY-----\r\n${line}\r\n${line}-longer\r\n-----END KEY-----`;
      const job = await client.exec(sandbox, {
        command: 'printf "%s\\n" "$KEY"; echo "debug=$DEBUG env=$APP_ENV"',
        env: { KEY: key, DEBUG: "1", APP_ENV: "dev" },
        waitMs: 30_000,
      });
      expect(job.state.status).toBe("succeeded");
      expect(job.log.text).toBe(
        "[redacted]\r\n[redacted]\r\n[redacted]\r\n[redacted]\ndebug=1 env=dev\n",
      );
    }, 30_000);

    test("#7 processes a job leaves behind end with it", async () => {
      const job = await client.exec(sandbox, {
        command: "sleep 600 & echo started",
        waitMs: 30_000,
      });
      expect(job.state).toMatchObject({ status: "succeeded", processAlive: false });
      const count = await client.exec(sandbox, {
        command:
          "for p in /proc/[0-9]*; do { tr '\\0' ' ' < $p/cmdline; } 2>/dev/null; echo; done | grep -c '^sleep 600' || true",
        waitMs: 30_000,
      });
      expect(count.log.text.trim()).toBe("0");
    }, 60_000);

    test("#3 an artifact is checked against its job's snapshot, not a later sync", async () => {
      await client.sync(sandbox, await captureSource(repo));
      const build = await client.exec(sandbox, {
        command: "echo 'module.exports = 99;' > answer.js",
        waitMs: 30_000,
      });
      const artifact = await client.fetchArtifact(sandbox, "answer.js", { jobId: build.job.id });
      await writeFile(path.join(repo, "answer.js"), "module.exports = 'newer local edit';\n");
      await client.sync(sandbox, await captureSource(repo));
      await expect(
        client.applyArtifact(sandbox, { localPath: artifact.localPath, target: "answer.js" }),
      ).rejects.toBeInstanceOf(ArtifactConflictError);
      expect(await readFile(path.join(repo, "answer.js"), "utf8")).toContain("newer local edit");
    }, 60_000);

    test("a second account cannot operate this sandbox", async () => {
      const other = createSandboxClient({
        backend: createBackend("docker-b", run),
        store: createFileSandboxStore(storeDir),
      });
      await expect(other.get(sandbox)).rejects.toThrow(/belongs to direct account "docker-a"/);
      await expect(other.get({ ...sandbox, account: "docker-b" })).rejects.toThrow(
        /not created by direct account "docker-b"/,
      );
    });

    test("destroy removes the container", async () => {
      const destroyed = await client.destroy(sandbox);
      expect(destroyed.state).toBe("terminated");
      expect(
        execFileSync("docker", ["ps", "-aq", "--filter", `label=gitterm_test_run=${run}`])
          .toString()
          .trim(),
      ).toBe("");
    }, 60_000);
  });
