// Runs inside the sandbox with plain Node. Prints one JSON line with CPU and disk numbers.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");

const ITERATIONS = 40_000_000;

function loop(iterations) {
  let checksum = 0x12345678;
  for (let index = 0; index < iterations; index += 1) {
    checksum = Math.imul(checksum ^ index, 2654435761);
    checksum ^= checksum >>> 13;
  }
  return checksum >>> 0;
}

if (!isMainThread) {
  loop(workerData);
  parentPort.postMessage("done");
} else {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

async function main() {
  loop(2_000_000);
  let started = performance.now();
  loop(ITERATIONS);
  const single = ITERATIONS / (performance.now() - started) / 1000;

  const cores = os.cpus().length;
  started = performance.now();
  await Promise.all(
    Array.from(
      { length: cores },
      () =>
        new Promise((resolve, reject) => {
          const worker = new Worker(__filename, { workerData: ITERATIONS });
          worker.once("message", resolve);
          worker.once("error", reject);
        }),
    ),
  );
  const all = (ITERATIONS * cores) / (performance.now() - started) / 1000;

  // In the home directory, where a checkout lives, not /tmp (often memory).
  const dir = fs.mkdtempSync(path.join(os.homedir(), ".bench-disk-"));
  try {
    const sizeMiB = 128;
    const block = Buffer.alloc(1024 * 1024, 0x5a);
    const file = path.join(dir, "big.bin");
    started = performance.now();
    const fd = fs.openSync(file, "w");
    for (let index = 0; index < sizeMiB; index += 1) fs.writeSync(fd, block);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    const write = sizeMiB / ((performance.now() - started) / 1000);
    fs.unlinkSync(file);

    const small = Buffer.alloc(4096, 0x61);
    started = performance.now();
    for (let index = 0; index < 2000; index += 1) {
      const sub = path.join(dir, `d${index % 50}`);
      if (index < 50) fs.mkdirSync(sub);
      fs.writeFileSync(path.join(sub, `f${index}.js`), small);
    }
    for (const sub of fs.readdirSync(dir))
      for (const name of fs.readdirSync(path.join(dir, sub)))
        fs.unlinkSync(path.join(dir, sub, name));
    const smallFiles = performance.now() - started;

    console.log(
      "BENCH_RESULT=" +
        JSON.stringify({
          "cpu.single_miter": Number(single.toFixed(1)),
          "cpu.all_miter": Number(all.toFixed(1)),
          "disk.write_mibps": Number(write.toFixed(1)),
          "disk.small_files_ms": Math.round(smallFiles),
        }),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
