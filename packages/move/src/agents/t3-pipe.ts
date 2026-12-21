import { randomBytes } from "node:crypto";
import net from "node:net";

/**
 * A way back from a workspace to this machine's T3 Code, for as long as `gitterm t3 return`
 * runs. A workspace cannot reach a laptop, but the laptop can reach the workspace: the relay
 * below listens on the workspace's loopback (PIPE_PORT) and hands each connection T3 makes
 * there to this machine over a WebSocket on a public workspace port (RELAY_PORT). Only a
 * holder of the random token can take those connections. The relay opens that port only once
 * it holds both, and closes it when it stops.
 */
export const PIPE_PORT = 4777;
export const RELAY_PORT = 4778;

/**
 * The workspace side: Node only, no packages. `node relay.js <token>` prints `ready` once it
 * holds both ports, or `error <why>` and exits, such as when another relay or app has one.
 */
export const RELAY_SOURCE = String.raw`
const http = require("node:http");
const net = require("node:net");
const crypto = require("node:crypto");
const cp = require("node:child_process");
const token = Buffer.from(process.argv[2]);
const PIPE_PORT = ${PIPE_PORT}, RELAY_PORT = ${RELAY_PORT};

let bound = false;
/** Stops, closing the public port first if this relay is the one behind it; exits 2 if that fails. */
function stop(code) {
  if (bound) try { cp.execFileSync("gitterm", ["ports", "close", String(RELAY_PORT)], { stdio: "ignore", timeout: 60000 }); } catch { code = 2; }
  process.exit(code);
}
process.on("SIGTERM", () => stop(0));
process.on("SIGINT", () => stop(0));

function frame(opcode, payload) {
  const length = payload.length;
  let head;
  if (length < 126) head = Buffer.from([0x80 | opcode, length]);
  else if (length < 65536) head = Buffer.from([0x80 | opcode, 126, length >> 8, length & 255]);
  else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 127; head.writeBigUInt64BE(BigInt(length), 2); }
  return Buffer.concat([head, payload]);
}

const open = new Set();
/** Answers a WebSocket upgrade and reads its frames. */
function accept(req, socket, head, onMessage, onClose) {
  const key = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + key + "\r\n\r\n");
  socket.setNoDelay(true);
  let buffer = Buffer.from(head || []);
  let parts = [];
  const ws = {
    send: (data) => socket.write(frame(2, data)),
    text: (text) => socket.write(frame(1, Buffer.from(text))),
    ping: () => socket.write(frame(9, Buffer.alloc(0))),
    close: () => socket.end(frame(8, Buffer.alloc(0))),
  };
  const read = () => {
    for (;;) {
      if (buffer.length < 2) return;
      const fin = buffer[0] & 0x80, opcode = buffer[0] & 0x0f, masked = buffer[1] & 0x80;
      let length = buffer[1] & 0x7f, offset = 2;
      if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
      const maskAt = offset;
      if (masked) offset += 4;
      if (buffer.length < offset + length) return;
      let data = Buffer.from(buffer.subarray(offset, offset + length));
      if (masked) for (let i = 0; i < data.length; i++) data[i] ^= buffer[maskAt + (i & 3)];
      buffer = buffer.subarray(offset + length);
      if (opcode === 8) return ws.close();
      if (opcode === 9) { socket.write(frame(10, data)); continue; }
      if (opcode === 10) continue;
      parts.push(data);
      if (fin) { onMessage(Buffer.concat(parts)); parts = []; }
    }
  };
  socket.on("data", (data) => { buffer = Buffer.concat([buffer, data]); read(); });
  socket.on("error", () => {});
  socket.on("close", () => { open.delete(ws); onClose(); });
  open.add(ws);
  read();
  return ws;
}
// Proxies close quiet connections.
setInterval(() => open.forEach((ws) => ws.ping()), 20000).unref();

let control = null;
let quit;
const pending = new Map();
let next = 0;

const relay = http.createServer((req, res) => { res.writeHead(404); res.end(); });
relay.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://relay");
  const given = Buffer.from(url.searchParams.get("token") || "");
  if (given.length !== token.length || !crypto.timingSafeEqual(given, token) || !req.headers["sec-websocket-key"])
    return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  if (url.pathname === "/control") {
    if (control) control.close();
    clearTimeout(quit);
    // The laptop is gone: nothing reconnects (a new return starts its own relay), so stop.
    const ws = accept(req, socket, head, () => {}, () => {
      if (control === ws) stop(0);
    });
    control = ws;
    return;
  }
  const tcp = url.pathname === "/data" && pending.get(url.searchParams.get("id"));
  if (!tcp) return socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
  pending.delete(url.searchParams.get("id"));
  const ws = accept(req, socket, head, (data) => tcp.write(data), () => tcp.destroy());
  tcp.on("data", (data) => ws.send(data));
  tcp.on("close", () => ws.close());
  tcp.resume();
});
const pipe = net.createServer((tcp) => {
  tcp.on("error", () => {});
  if (!control) return tcp.destroy();
  tcp.pause();
  const id = String(++next);
  pending.set(id, tcp);
  setTimeout(() => { if (pending.delete(id)) tcp.destroy(); }, 15000).unref();
  control.text(id);
});

const listen = (server, port, host) =>
  new Promise((resolve, reject) =>
    server
      .once("error", (error) => reject(error.code === "EADDRINUSE" ? new Error("port " + port + " is in use") : error))
      .listen(port, host, resolve),
  );
listen(pipe, PIPE_PORT, "127.0.0.1")
  .then(() => listen(relay, RELAY_PORT, "0.0.0.0"))
  .then(() => {
    let port;
    try {
      port = JSON.parse(cp.execFileSync("gitterm", ["ports", "open", String(RELAY_PORT), "--public", "--json"], { encoding: "utf8", timeout: 120000, stdio: ["ignore", "pipe", "pipe"] }));
    } catch (error) {
      throw new Error("could not open port " + RELAY_PORT + ": " + String(error.stderr || error.message).trim().slice(-300));
    }
    bound = true;
    if (!port.url) throw new Error("port " + RELAY_PORT + " has no URL");
    process.stdout.write("ready " + port.url + "\n");
    // Stop if this machine never connects.
    quit = setTimeout(() => stop(0), 60000);
  })
  .catch((error) => {
    process.stdout.write("error " + error.message + "\n");
    stop(1);
  });
`;

export const relayToken = () => randomBytes(24).toString("hex");

/**
 * This machine's end: connects to the relay at `relayUrl` and carries each connection to
 * `target`, this machine's T3 Code. Resolves once connected; `close` ends the pipe.
 */
export async function openPipe(relayUrl: string, token: string, target: URL) {
  const base = relayUrl.replace(/^http/, "ws").replace(/\/+$/, "");
  const port = Number(target.port || (target.protocol === "https:" ? 443 : 80));
  const sockets = new Set<{ close(): void }>();
  const control = new WebSocket(`${base}/control?token=${token}`);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("The workspace relay did not answer.")),
      30_000,
    );
    control.addEventListener("open", () => (clearTimeout(timer), resolve()), { once: true });
    control.addEventListener(
      "error",
      () => (clearTimeout(timer), reject(new Error("Could not reach the workspace relay."))),
      { once: true },
    );
  });
  control.addEventListener("message", (event) => {
    const ws = new WebSocket(`${base}/data?id=${String(event.data)}&token=${token}`);
    ws.binaryType = "arraybuffer";
    const tcp = net.connect(port, target.hostname);
    const queued: Buffer[] = [];
    tcp.on("data", (data) =>
      ws.readyState === WebSocket.OPEN ? ws.send(data) : queued.push(data),
    );
    tcp.on("close", () => ws.close());
    tcp.on("error", () => ws.close());
    ws.addEventListener("open", () => queued.splice(0).forEach((data) => ws.send(data)));
    ws.addEventListener("message", (message) =>
      tcp.write(Buffer.from(message.data as ArrayBuffer)),
    );
    ws.addEventListener("close", () => (tcp.destroy(), sockets.delete(ws)));
    sockets.add(ws);
  });
  const closed = new Promise<void>((resolve) =>
    control.addEventListener("close", () => resolve(), { once: true }),
  );
  return {
    /** Settles when the relay goes away. */
    closed,
    close() {
      control.close();
      for (const socket of sockets) socket.close();
    },
  };
}
