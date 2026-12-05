import { expect, test } from "bun:test";
import { createServer } from "node:net";
import { once } from "node:events";
import { EXEC_SERVER_SOURCE } from "./exec-server";

test("guest previews have a separate credential and can upgrade to WebSockets", async () => {
  const portPicker = createServer().listen(0, "::");
  await once(portPicker, "listening");
  const address = portPicker.address();
  if (!address || typeof address === "string") throw new Error("No port selected");
  const port = address.port;
  await new Promise<void>((resolve) => portPicker.close(() => resolve()));
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      if (request.headers.has("x-gitterm-token") || request.headers.has("x-gitterm-port"))
        return new Response("unexpected private headers", { status: 500 });
      if (server.upgrade(request)) return;
      return new Response("preview");
    },
    websocket: {
      message(socket, message) {
        socket.send(message);
      },
    },
  });
  const child = Bun.spawn(["node", "-e", EXEC_SERVER_SOURCE], {
    env: {
      ...process.env,
      PORT: String(port),
      GITTERM_EXEC_TOKEN: "exec",
      GITTERM_PREVIEW_TOKEN: "preview",
    },
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    let healthy = false;
    for (let attempt = 0; attempt < 30 && !healthy; attempt++) {
      healthy = await fetch(`${base}/healthz`).then(
        (r) => r.ok,
        () => false,
      );
      if (!healthy) await Bun.sleep(30);
    }
    expect(healthy).toBe(true);
    const headers = { "x-gitterm-token": "preview", "x-gitterm-port": String(upstream.port) };
    expect(await (await fetch(base, { headers })).text()).toBe("preview");
    expect(
      (await fetch(`${base}/run`, { method: "POST", headers: { "x-gitterm-token": "preview" } }))
        .status,
    ).toBe(401);
    expect(
      (await fetch(base, { headers: { ...headers, "x-gitterm-port": String(port) } })).status,
    ).toBe(400);
    const result = await fetch(`${base}/run`, {
      method: "POST",
      headers: { "x-gitterm-token": "exec" },
      body: JSON.stringify({ command: "echo ready; exit 7" }),
    });
    expect(await result.json()).toMatchObject({ exitCode: 7, stdout: "ready\n" });
    expect(
      await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(base.replace("http:", "ws:"), { headers } as never);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error("WebSocket timed out"));
        }, 2000);
        ws.addEventListener("open", () => ws.send("ready"));
        ws.addEventListener("message", (event) => {
          clearTimeout(timer);
          ws.close();
          resolve(String(event.data));
        });
        ws.addEventListener("error", () => {
          clearTimeout(timer);
          reject(new Error("WebSocket upgrade failed"));
        });
      }),
    ).toBe("ready");
  } finally {
    child.kill();
    upstream.stop(true);
    await child.exited;
  }
});
