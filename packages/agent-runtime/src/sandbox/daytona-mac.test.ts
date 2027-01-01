import { expect, test } from "bun:test";
import { createDaytonaSandboxTransport } from "./daytona";

test("Mac placement never requests a purchase or falls back to another model", async () => {
  const previous = process.env.DAYTONA_V2_API_URL;
  const requests: unknown[] = [];
  let slotsUsed = 1;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/mac-models")
        return Response.json({
          mac_models: [
            {
              id: "m4-10c-16g",
              name: "M4",
              cores: 10,
              memory_mib: 16384,
              disk_mib: 81920,
              sandbox_disk_mib: 80000,
              max_sandboxes: 1,
              default_size: null,
            },
          ],
        });
      if (path === "/reservations" && req.method === "GET")
        return Response.json({
          reservations: [
            {
              model: "m4-10c-16g",
              id: "res_test",
              org_id: "org_test",
              project_id: "project_test",
              region_id: "us-east-bos-1",
              status: "active",
              origin: "manual",
              auto_renew: false,
              slots_used: slotsUsed,
              period_n: 1,
              period_seconds: 86400,
              renewal_pending: false,
              created_at: "2026-01-01T00:00:00Z",
              resources_used: { cores: 0, memory_mib: 0, disk_mib: 0 },
            },
          ],
          next_cursor: null,
        });
      requests.push({ path, body: await req.json() });
      return Response.json({ code: "NO_MAC_AVAILABLE", message: "Busy" }, { status: 409 });
    },
  });
  try {
    process.env.DAYTONA_V2_API_URL = server.url.origin;
    const transport = createDaytonaSandboxTransport({ apiKey: "test" });
    const input = { labels: {}, machine: { macModel: "m4-10c-16g" }, timeoutMs: 600000 };
    await expect(transport.create(input)).rejects.toThrow("free slot");
    expect(requests).toEqual([]);
    slotsUsed = 0;
    await expect(transport.create(input)).rejects.toThrow("No reserved Mac");
    expect(requests).toMatchObject([
      { path: "/sandboxes/macos", body: { reservation: "res_test" } },
    ]);
  } finally {
    if (previous === undefined) delete process.env.DAYTONA_V2_API_URL;
    else process.env.DAYTONA_V2_API_URL = previous;
    server.stop(true);
  }
});
