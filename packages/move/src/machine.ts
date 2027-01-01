import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { RESULT_MARKER } from "./script.js";

/** Where an agent runs: this computer, or a cloud workspace reached through GitTerm. */
export interface Machine {
  /** Runs an operation of an agent's script (see `agentScript`) there. Throws its error. */
  agent<T = Record<string, unknown>>(
    script: string,
    op: string,
    input?: Record<string, unknown>,
  ): Promise<T>;
  /** Runs a `node -e` style script (it reads its arguments from argv[1]) in a directory. */
  script(
    directory: string,
    script: string,
    args: string[],
  ): Promise<{ exit: number; stdout: string }>;
  writeFile(file: string, data: Buffer): Promise<void>;
  readFile(file: string): Promise<Buffer>;
  remove(file: string): Promise<void>;
}

export type Exec = (command: string) => Promise<{ exitCode: number; stdout: string }>;

/** `node -e` scripts read argv[1]; run from a file, that is the file. Drop it. */
const asFile = (script: string) => `process.argv.splice(1, 1);\n${script}`;

function parseResult<T>(stdout: string): T {
  const line = stdout.split("\n").findLast((item) => item.startsWith(RESULT_MARKER));
  if (!line) throw new Error(`The agent script printed no result: ${stdout.trim().slice(-500)}`);
  const result = JSON.parse(line.slice(RESULT_MARKER.length)) as { ok: boolean; error?: string };
  if (!result.ok) throw new Error(result.error ?? "The agent script failed");
  return result as T;
}

function run(file: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv }) {
  return new Promise<{ exit: number; stdout: string }>((resolve) => {
    execFile(
      process.execPath,
      [file, ...args],
      {
        cwd: options.cwd,
        env: { ...process.env, ...options.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
        maxBuffer: 256 << 20,
        timeout: 300_000,
      },
      (error, stdout) =>
        resolve({
          exit: error ? (typeof error.code === "number" ? error.code : 1) : 0,
          stdout: String(stdout),
        }),
    );
  });
}

/** This computer. `env` points the agent elsewhere (tests use it for a second agent home). */
export function localMachine(env: NodeJS.ProcessEnv = {}): Machine {
  const withFile = async <T>(content: string, use: (file: string) => Promise<T>) => {
    const dir = path.join(tmpdir(), `gitterm-agent-${randomUUID()}`);
    await mkdir(dir, { mode: 0o700 });
    try {
      const file = path.join(dir, "script.js");
      await writeFile(file, content, { mode: 0o600 });
      return await use(file);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  return {
    agent: (script, op, input = {}) =>
      withFile(script, async (file) => {
        const inputFile = `${file}.json`;
        await writeFile(inputFile, JSON.stringify({ ...input, op }), { mode: 0o600 });
        return parseResult((await run(file, [inputFile], { env })).stdout);
      }),
    script: (directory, script, args) =>
      withFile(asFile(script), (file) => run(file, args, { cwd: directory, env })),
    writeFile: async (file, data) => {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, data, { mode: 0o600 });
    },
    readFile: (file) => readFile(file),
    remove: (file) => rm(file, { recursive: true, force: true }),
  };
}

const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
const EXIT_MARKER = "__GITTERM_EXIT__";
/** Under the API's 120 000 character limit and Linux's 128 KiB limit on one argument. */
// exe.dev limits the whole command to 64 KB, including the shell wrapper.
const UPLOAD_CHUNK = 60_000;
const DOWNLOAD_CHUNK = 3 << 20;
const UPLOAD_CONCURRENCY = 16;
const DOWNLOAD_CONCURRENCY = 4;

async function mapConcurrent<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const failures: unknown[] = [];
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (!failures.length && next < items.length) {
        const index = next++;
        try {
          results[index] = await fn(items[index]!, index);
        } catch (error) {
          failures.push(error);
        }
      }
    }),
  );
  // Thrown only once every worker has stopped, so a caller's cleanup can't race one.
  if (failures.length) throw failures[0];
  return results;
}

/** Compresses `data` with gzip when it shrinks the payload enough to beat the wrapper. */
function packForUpload(data: Buffer): { encoded: string; decode: string } {
  if (data.length >= 256) {
    const gz = gzipSync(data, { level: 4 });
    if (gz.length + 32 < data.length)
      return { encoded: gz.toString("base64"), decode: "base64 -d | gzip -dc" };
  }
  return { encoded: data.toString("base64"), decode: "base64 -d" };
}

/**
 * A workspace, through a command runner. Some providers throw on a non-zero exit, so every
 * command reports its own exit code. Files travel as base64 (gzipped when smaller), in one
 * command when small. Agent scripts are uploaded once per content and reused.
 */
export function remoteMachine(exec: Exec): Machine {
  const shell = async (command: string) => {
    const { stdout } = await exec(`{ ${command}\n} 2>&1; printf '\\n${EXIT_MARKER}%s\\n' "$?"`);
    const match = new RegExp(`\\n?${EXIT_MARKER}(\\d+)\\n?$`).exec(stdout);
    if (!match) throw new Error(`The workspace command did not finish: ${stdout.slice(-300)}`);
    return { exit: Number(match[1]), stdout: stdout.slice(0, match.index) };
  };
  const writeRemote = async (
    file: string,
    data: Buffer | { encoded: string; decode: string },
    runAfter?: (target: string) => string | Promise<string>,
  ) => {
    const { encoded, decode } = Buffer.isBuffer(data) ? packForUpload(data) : data;
    const target = quote(file);
    const parent = `mkdir -p ${quote(path.posix.dirname(file))}`;
    if (encoded.length <= UPLOAD_CHUNK) {
      const cmd = `${parent} && printf '%s' '${encoded}' | ${decode} > ${target} && chmod 600 ${target}`;
      const written = await shell(runAfter ? `(${cmd} && ${await runAfter(target)})` : cmd);
      if (!runAfter && written.exit !== 0)
        throw new Error(`Could not write ${file} in the workspace`);
      return written;
    }
    const chunks: string[] = [];
    for (let offset = 0; offset < encoded.length; offset += UPLOAD_CHUNK)
      chunks.push(encoded.slice(offset, offset + UPLOAD_CHUNK));
    const qdir = quote(`${file}.parts-${randomUUID().slice(0, 8)}`);
    try {
      await mapConcurrent(chunks, UPLOAD_CONCURRENCY, async (chunk, index) => {
        const name = String(index).padStart(6, "0");
        const part = await shell(`mkdir -p ${qdir} && printf '%s' '${chunk}' > ${qdir}/${name}`);
        if (part.exit !== 0) throw new Error(`Could not upload ${file} to the workspace`);
      });
      const assemble = `${parent} && cat ${qdir}/* | ${decode} > ${target} && chmod 600 ${target} && rm -rf ${qdir}`;
      const done = await shell(runAfter ? `(${assemble} && ${await runAfter(target)})` : assemble);
      if (!runAfter && done.exit !== 0)
        throw new Error(`Could not assemble ${file} in the workspace`);
      return done;
    } catch (error) {
      await shell(`rm -rf ${qdir}`).catch(() => {});
      throw error;
    }
  };
  const uploaded = new Map<string, Promise<string>>();
  const installed = (content: string) => {
    const file = `/tmp/gitterm-agent-${createHash("sha256").update(content).digest("hex").slice(0, 16)}.js`;
    if (!uploaded.has(file))
      uploaded.set(
        file,
        writeRemote(file, Buffer.from(content)).then(
          () => file,
          (error) => {
            uploaded.delete(file);
            throw error;
          },
        ),
      );
    return uploaded.get(file)!;
  };
  return {
    agent: async (agentScript, op, input = {}) => {
      const payload = Buffer.from(JSON.stringify({ ...input, op }));
      const packed = packForUpload(payload);
      if (packed.encoded.length <= UPLOAD_CHUNK) {
        const script = quote(await installed(agentScript));
        const result = await shell(
          `(d=$(mktemp -d) && printf '%s' '${packed.encoded}' | ${packed.decode} > "$d/input.json" && node ${script} "$d/input.json"; s=$?; rm -rf "$d"; exit $s)`,
        );
        return parseResult(result.stdout);
      }
      const file = `/tmp/gitterm-agent-input-${randomUUID()}.json`;
      const scriptFilePromise = installed(agentScript);
      scriptFilePromise.catch(() => {});
      try {
        const result = await writeRemote(
          file,
          packed,
          async (target) =>
            `node ${quote(await scriptFilePromise)} ${target}; s=$?; rm -f ${target}; exit $s`,
        );
        return parseResult(result.stdout);
      } catch (error) {
        await shell(`rm -f ${quote(file)}`).catch(() => {});
        throw error;
      }
    },
    script: async (directory, script, args) => {
      const start = `cd ${quote(directory)} && GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 node`;
      const argv = args.map(quote).join(" ");
      const inline = `${start} -e ${quote(script)} -- ${argv}`;
      if (Buffer.byteLength(inline) <= UPLOAD_CHUNK) return shell(inline);
      return shell(`${start} ${quote(await installed(asFile(script)))} ${argv}`);
    },
    writeFile: async (file, data) => {
      await writeRemote(file, data);
    },
    readFile: async (file) => {
      const qfile = quote(file);
      const first = await shell(
        `n=$(wc -c < ${qfile}) && printf '%s:' "$n" && head -c ${DOWNLOAD_CHUNK} ${qfile} | base64 | tr -d '\\n'`,
      );
      if (first.exit !== 0) throw new Error(`Could not read ${file} in the workspace`);
      // The last line: a login shell can print its own first.
      const [size = "", content = ""] = first.stdout.trim().split("\n").pop()!.split(":");
      const total = Number(size);
      const firstPart = Buffer.from(content, "base64");
      const offsets: number[] = [];
      for (let offset = DOWNLOAD_CHUNK; offset < total; offset += DOWNLOAD_CHUNK)
        offsets.push(offset);
      const rest = await mapConcurrent(offsets, DOWNLOAD_CONCURRENCY, async (offset) => {
        const part = await shell(
          `tail -c +${offset + 1} ${qfile} | head -c ${DOWNLOAD_CHUNK} | base64 | tr -d '\\n'`,
        );
        if (part.exit !== 0) throw new Error(`Could not download ${file} from the workspace`);
        return Buffer.from(part.stdout.trim().split("\n").pop() ?? "", "base64");
      });
      const data = Buffer.concat([firstPart, ...rest]);
      if (data.length !== total) throw new Error(`Downloading ${file} was incomplete`);
      return data;
    },
    remove: async (file) => {
      await shell(`rm -rf ${quote(file)}`);
    },
  };
}
