import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { EC2Client } from "@aws-sdk/client-ec2";
import { accountHash } from "@gitterm/agent-runtime/sandbox/types";
import { vmStartup } from "../vm-startup";
import { createAwsSandboxTransport } from "./sandbox";

const config = {
  region: "eu-central-1",
  subnetId: "subnet-0abc",
  securityGroupId: "sg-0abc",
  deploymentId: "installation",
  secret: "test-secret",
};
const owner = accountHash(config.deploymentId);
const roleArn = "arn:aws:iam::123456789012:role/gitterm-access-s3";
const input = { timeoutMs: 60_000, labels: { gitterm_workspace: "one" } };

/** The command server on the "instance", which these tests reach on the loopback address. */
const writes: unknown[] = [];
let guest: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  guest = Bun.serve({
    hostname: "127.0.0.1",
    port: 39087,
    async fetch(request) {
      if (request.method === "PUT") writes.push(await request.json());
      return new Response("ok");
    },
  });
});
afterAll(() => guest.stop(true));
beforeEach(() => void (writes.length = 0));

type Vm = {
  id: string;
  token: string;
  state: string;
  tags: [string, string][];
  hibernates: string;
};
const item = (vm: Vm, ip: string) =>
  `<item><instanceId>${vm.id}</instanceId><clientToken>${vm.token}</clientToken>
   <instanceState><name>${vm.state}</name></instanceState>${ip}
   <hibernationOptions><configured>${vm.hibernates}</configured></hibernationOptions>
   <tagSet>${vm.tags.map(([key, value]) => `<item><key>${key}</key><value>${value}</value></item>`).join("")}</tagSet></item>`;

/** EC2's wire format behind the real client, so its retries and error parsing are tested too. */
function fakeEc2(
  options: {
    hibernation?: boolean;
    noAddress?: boolean;
    /** Launches that start an instance whose answer never arrives. */
    lostAnswers?: number;
    /** Terminations refused because EC2 doesn't know the new instance yet. */
    unknownFor?: number;
    /** Starts that work but whose answer never arrives, while EC2 still reports "stopped". */
    lostStarts?: boolean;
    refuse?: Record<string, { status: number; code: string }>;
  } = {},
) {
  const vms: Vm[] = [];
  const calls: URLSearchParams[] = [];
  let { lostAnswers = 0, unknownFor = 0 } = options;
  const ip = options.noAddress ? "" : "<privateIpAddress>127.0.0.1</privateIpAddress>";
  const answer = (params: URLSearchParams): string | { status: number; code: string } => {
    const action = params.get("Action")!;
    const vm = vms.find(({ id }) => id === params.get("InstanceId.1"));
    const refused = options.refuse?.[`${action}${params.get("Hibernate") === "true" ? ":h" : ""}`];
    if (refused) return refused;
    switch (action) {
      case "DescribeInstanceTypes":
        return `<instanceTypeSet><item><memoryInfo><sizeInMiB>16384</sizeInMiB></memoryInfo>
          <processorInfo><supportedArchitectures><item>x86_64</item></supportedArchitectures></processorInfo>
          <hibernationSupported>${options.hibernation !== false}</hibernationSupported></item></instanceTypeSet>`;
      case "RunInstances": {
        const token = params.get("ClientToken")!;
        let started = vms.find((other) => other.token === token);
        if (!started) {
          const tags: [string, string][] = [];
          for (let i = 1; params.has(`TagSpecification.1.Tag.${i}.Key`); i++)
            tags.push([
              params.get(`TagSpecification.1.Tag.${i}.Key`)!,
              params.get(`TagSpecification.1.Tag.${i}.Value`)!,
            ]);
          started = {
            id: `i-0${vms.length + 1}`,
            token,
            tags,
            state: "pending",
            hibernates: params.get("HibernationOptions.Configured")!,
          };
          vms.push(started);
        }
        if (lostAnswers-- > 0) throw Object.assign(new Error("lost"), { code: "ECONNRESET" });
        const body = `<instancesSet>${item(started, ip)}</instancesSet>`;
        started.state = "running";
        return body;
      }
      case "DescribeInstances": {
        const byToken = vms.find(({ token }) => token === params.get("Filter.1.Value.1"));
        const actual = vm ?? byToken;
        const found =
          actual && options.lostStarts && params.has("InstanceId.1")
            ? { ...actual, state: "stopped" }
            : actual;
        if (!found && params.has("InstanceId.1"))
          return { status: 400, code: "InvalidInstanceID.NotFound" };
        return `<reservationSet>${found ? `<item><instancesSet>${item(found, ip)}</instancesSet></item>` : ""}</reservationSet>`;
      }
      case "StopInstances":
        vm!.state = "stopped";
        return "";
      case "StartInstances":
        vm!.state = "running";
        if (options.lostStarts) throw Object.assign(new Error("lost"), { code: "ECONNRESET" });
        return "";
      case "TerminateInstances":
        if (!vm || unknownFor-- > 0) return { status: 400, code: "InvalidInstanceID.NotFound" };
        vm.state = "terminated";
        return "";
      default:
        throw new Error(`Unexpected ${action}`);
    }
  };
  const client = new EC2Client({
    region: config.region,
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
    requestHandler: {
      async handle(request: { body: string }) {
        const params = new URLSearchParams(request.body);
        calls.push(params);
        const result = answer(params);
        const [statusCode, body] =
          typeof result === "string"
            ? [200, `<Response>${result}</Response>`]
            : [
                result.status,
                `<Response><Errors><Error><Code>${result.code}</Code><Message>no</Message></Error></Errors></Response>`,
              ];
        return {
          response: { statusCode, headers: {}, body: new TextEncoder().encode(body) },
        };
      },
    } as never,
  });
  const of = (action: string) => calls.filter((call) => call.get("Action") === action);
  return { transport: createAwsSandboxTransport(config, client), vms, of };
}

const script = (launch: URLSearchParams) =>
  Buffer.from(launch.get("UserData")!, "base64").toString();

test("starts a private, encrypted instance that can hibernate, and sends env only to the guest", async () => {
  const { transport, vms, of } = fakeEc2();
  const sandbox = await transport.create({
    ...input,
    env: { SECRET: "only-for-the-guest" },
    machine: { instanceType: "m7i.xlarge", diskGb: 40 },
  });
  expect(sandbox).toMatchObject({ id: "i-01", state: "running", labels: input.labels });

  const launch = of("RunInstances")[0]!;
  expect(Object.fromEntries(launch)).toMatchObject({
    ImageId: "resolve:ssm:/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64",
    InstanceType: "m7i.xlarge",
    // 40 GiB for files and 16 GiB for the memory.
    "BlockDeviceMapping.1.Ebs.VolumeSize": "56",
    "BlockDeviceMapping.1.Ebs.Encrypted": "true",
    "BlockDeviceMapping.1.Ebs.DeleteOnTermination": "true",
    "NetworkInterface.1.AssociatePublicIpAddress": "false",
    "NetworkInterface.1.SubnetId": "subnet-0abc",
    "MetadataOptions.HttpTokens": "required",
    "MetadataOptions.HttpPutResponseHopLimit": "1",
  });
  expect(launch.has("KeyName")).toBe(false);
  expect(vms[0]!.tags).toContainEqual(["gitterm_deployment", owner]);
  expect(decodeURIComponent(launch.toString()) + script(launch)).not.toContain(
    "only-for-the-guest",
  );
  expect(writes).toEqual([{ SECRET: "only-for-the-guest" }]);
  // EC2 refuses user data above 16 KB.
  expect(script(launch).length).toBeLessThan(16_384);

  const preview = await transport.preview(sandbox.id, 3000);
  expect(preview.url).toBe("http://127.0.0.1:39087/");
  expect(preview.headers["x-gitterm-port"]).toBe("3000");
});

test("gives the sandbox a role and the metadata address only with an access profile", async () => {
  const { transport, of } = fakeEc2();
  await transport.create(input);
  await transport.create({ ...input, machine: { roleArn } });
  const [without, withRole] = of("RunInstances");
  expect(without!.has("IamInstanceProfile.Name")).toBe(false);
  expect(script(without!)).not.toContain("169.254.169.254");
  expect(withRole!.get("IamInstanceProfile.Name")).toBe("gitterm-access-s3");
  expect(withRole!.get("MetadataOptions.HttpPutResponseHopLimit")).toBe("2");
  expect(script(withRole!)).toContain("-d 169.254.169.254/32 -p tcp --dport 80 -j RETURN");
});

test("keeps the sandbox out of private networks unless the provider allows it", () => {
  const blocked = (allowPrivateNetwork?: boolean) =>
    /^for cidr in (.*?); do$/ms.exec(
      vmStartup({ image: "x", execToken: "e", previewToken: "p", root: "/r", allowPrivateNetwork }),
    )![1]!;
  for (const range of ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"]) {
    expect(blocked()).toContain(range);
    expect(blocked(true)).not.toContain(range);
  }
  expect(blocked(true)).toContain("169.254.0.0/16");
});

test("a launch whose answer is lost is retried without a second instance", async () => {
  const { transport, vms, of } = fakeEc2({ lostAnswers: 1 });
  expect((await transport.create(input)).id).toBe("i-01");
  expect(of("RunInstances")).toHaveLength(2);
  expect(vms).toHaveLength(1);
});

test("a launch that never answers still has its instance terminated", async () => {
  const { transport, vms } = fakeEc2({ lostAnswers: 99 });
  await expect(transport.create(input)).rejects.toThrow("EC2 request failed");
  expect(vms.map(({ state }) => state)).toEqual(["terminated"]);
});

test("a failed create terminates its instance, even while EC2 doesn't know it yet", async () => {
  const { transport, vms } = fakeEc2({ noAddress: true, unknownFor: 1 });
  await expect(transport.create(input)).rejects.toThrow("no private IPv4 address");
  expect(vms.map(({ state }) => state)).toEqual(["terminated"]);
});

test("a refused launch names the error and looks for nothing to clean up", async () => {
  const { transport, of } = fakeEc2({
    refuse: { RunInstances: { status: 403, code: "UnauthorizedOperation" } },
  });
  await expect(transport.create(input)).rejects.toMatchObject({
    code: "auth",
    message: "EC2 refused the request (UnauthorizedOperation).",
  });
  expect(of("DescribeInstances")).toHaveLength(0);
});

test.each([
  ["hibernates", {}, ["true"]],
  ["stops when the type can't hibernate", { hibernation: false }, ["false"]],
  [
    "stops when EC2 isn't ready to hibernate",
    { refuse: { "StopInstances:h": { status: 400, code: "UnsupportedOperation" } } },
    ["true", "false"],
  ],
])("pause %s, and resume starts the same instance", async (_name, options, stops) => {
  const { transport, vms, of } = fakeEc2(options);
  const { id } = await transport.create(input);
  const preview = await transport.preview(id, 3000);
  await transport.pause(id);
  expect(of("StopInstances").map((call) => call.get("Hibernate"))).toEqual(stops);
  expect((await transport.info(id)).state).toBe("paused");
  await transport.resume(id);
  expect((await transport.info(id)).state).toBe("running");
  expect(await transport.preview(id, 3000)).toEqual(preview);
  expect(vms).toHaveLength(1);
});

const stoppedVm = (): Vm => ({
  id: "i-0a",
  token: "ours",
  state: "stopped",
  tags: [["gitterm_deployment", owner]],
  hibernates: "false",
});
const refused = { status: 403, code: "UnauthorizedOperation" };

test.each([
  ["a start that never answers", { lostStarts: true }, "EC2 request failed"],
  ["an instance that can't be reached", { noAddress: true }, "no private IPv4 address"],
])("a resume failed by %s stops the instance, or says it may be running", async (...args) => {
  const [, options, message] = args;
  const stops = fakeEc2(options);
  stops.vms.push(stoppedVm());
  const error = await stops.transport.resume("i-0a").catch((cause) => cause);
  expect(error.message).toContain(message);
  expect(error.mayBeRunning).toBeUndefined();
  expect(stops.vms[0]!.state).toBe("stopped");

  const stuck = fakeEc2({ ...options, refuse: { StopInstances: refused } });
  stuck.vms.push(stoppedVm());
  await expect(stuck.transport.resume("i-0a")).rejects.toMatchObject({
    message: expect.stringContaining(message),
    mayBeRunning: true,
  });
  expect(stuck.vms[0]!.state).toBe("running");
});

test("a refused start leaves nothing to stop", async () => {
  const { transport, vms, of } = fakeEc2({ refuse: { StartInstances: refused } });
  vms.push(stoppedVm());
  const error = await transport.resume("i-0a").catch((cause) => cause);
  expect(error).toMatchObject({ code: "auth" });
  expect(error.mayBeRunning).toBeUndefined();
  expect(of("StopInstances")).toHaveLength(0);
});

test("deleting twice succeeds and reports the sandbox gone", async () => {
  const { transport, of } = fakeEc2();
  const { id } = await transport.create(input);
  await transport.destroy(id);
  await transport.destroy(id);
  expect(of("TerminateInstances")).toHaveLength(1);
  expect((await transport.info(id)).state).toBe("terminated");
});

test("never touches an instance of another deployment", async () => {
  const { transport, vms, of } = fakeEc2();
  vms.push({
    id: "i-0f",
    token: "theirs",
    state: "running",
    tags: [["gitterm_deployment", "other"]],
    hibernates: "true",
  });
  await expect(transport.pause("i-0f")).rejects.toThrow("not found");
  await expect(transport.run("i-0f", "true")).rejects.toThrow("not found");
  await transport.destroy("i-0f");
  expect(of("StopInstances")).toHaveLength(0);
  expect(of("TerminateInstances")).toHaveLength(0);
});

test("a refused lookup is an error, not a deleted sandbox", async () => {
  const { transport } = fakeEc2({
    refuse: { DescribeInstances: { status: 403, code: "UnauthorizedOperation" } },
  });
  await expect(transport.info("i-01")).rejects.toMatchObject({ code: "auth" });
  await expect(transport.destroy("i-01")).rejects.toMatchObject({ code: "auth" });
});
