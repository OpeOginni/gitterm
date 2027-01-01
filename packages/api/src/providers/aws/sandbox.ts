import { randomUUID } from "node:crypto";
import {
  DescribeInstancesCommand,
  DescribeInstanceTypesCommand,
  EC2Client,
  RunInstancesCommand,
  StartInstancesCommand,
  StopInstancesCommand,
  TerminateInstancesCommand,
  type Instance,
} from "@aws-sdk/client-ec2";
import {
  createExecServerClient,
  execServerToken,
} from "@gitterm/agent-runtime/sandbox/exec-server";
import {
  accountHash,
  discardFailedCreate,
  SANDBOX_PROVIDER_PROFILES,
  SandboxProviderError,
  stopFailedResume,
  terminated,
  validateLifetime,
  type SandboxProviderInfo,
  type SandboxTransport,
} from "@gitterm/agent-runtime/sandbox/types";
import { awsRoleArnSchema, providerMachineOptionsSchemas } from "@gitterm/schema";
import { DEFAULT_MACHINE, PROVIDER_MACHINES } from "@gitterm/schema/machines";
import { VM_EXEC_ENV_FILE, VM_EXEC_PORT, VM_IMAGE, vmStartup } from "../vm-startup";

/** Checked by the provider config schema. */
type Config = {
  region: string;
  subnetId: string;
  securityGroupId: string;
  allowPrivateNetwork?: boolean;
  accessKeyId?: string;
  secretAccessKey?: string;
  deploymentId: string;
  secret: string;
};

const PROFILE = SANDBOX_PROVIDER_PROFILES.aws;
/** `roleArn` comes from an approved access profile, never from a machine profile. */
const machineSchema = providerMachineOptionsSchemas.aws.extend({
  roleArn: awsRoleArnSchema.optional(),
});
const MEDIUM = machineSchema.parse(
  PROVIDER_MACHINES.aws!.find((machine) => machine.key === DEFAULT_MACHINE)!.providerOptions,
);
/** Docker Hub's official image on Amazon's registry, which allows EC2 many more pulls. */
const DEFAULT_IMAGE = "public.ecr.aws/docker/library/node:24-bookworm";
const AMI = "resolve:ssm:/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-";
const ROOT = "/var/lib/gitterm";
/**
 * cloud-init runs user data at the first boot only, so the script keeps itself for later ones.
 * Amazon's public registry turns away a pull now and then, so that is retried.
 */
const prepare = (image: string) => `boot=/var/lib/cloud/scripts/per-boot/gitterm
[ "$0" = "$boot" ] || install -D -m 700 "$0" "$boot"
command -v docker >/dev/null || dnf install -y -q docker
systemctl start docker
for try in 1 2 3 4 5 6; do
  docker image inspect '${image}' >/dev/null 2>&1 || docker pull -q '${image}' && break
  sleep "$try"
done
`;
const OWNER_TAG = "gitterm_deployment";
/** AWS hibernates Linux instances with less memory than this. */
const MAX_HIBERNATE_MIB = 150 * 1024;
/** The server closes a silent API request after 255 s, so nothing may wait longer than this. */
const READY_MS = 210_000;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** `providerCode` is set only when EC2 refused the request, so nothing was started. */
function ec2Error(error: unknown): SandboxProviderError {
  const { name, message, $metadata } = error as Error & {
    $metadata?: { httpStatusCode?: number };
  };
  const status = $metadata?.httpStatusCode ?? 0;
  const refused = status >= 400 && status < 500;
  const action = /perform: (ec2:\w+|iam:\w+|ssm:\w+)/.exec(message)?.[1];
  return new SandboxProviderError(
    name.startsWith("InvalidInstanceID")
      ? "not_found"
      : /Throttl|RequestLimitExceeded/.test(name)
        ? "rate_limited"
        : status === 401 || status === 403 || /Credentials|ExpiredToken/.test(name)
          ? "auth"
          : /^(Abort|Timeout)Error$/.test(name)
            ? "timeout"
            : "provider",
    refused
      ? `EC2 refused ${action ?? "the request"} (${name}).`
      : `The EC2 request failed (${name}).`,
    refused ? { providerCode: name } : {},
  );
}

const tagOf = (vm: Instance, key: string) => vm.Tags?.find((tag) => tag.Key === key)?.Value;

function info(vm: Instance): SandboxProviderInfo {
  const state = vm.State?.Name;
  return {
    id: vm.InstanceId!,
    // A stop can't be called back, and `resume` waits for it.
    state:
      state === "running"
        ? "running"
        : state === "stopping" || state === "stopped"
          ? "paused"
          : "pending",
    labels: Object.fromEntries(
      (vm.Tags ?? [])
        .filter(({ Key }) => Key?.startsWith("gitterm_") && Key !== OWNER_TAG)
        .map(({ Key, Value }) => [Key!, Value ?? ""]),
    ),
    startedAt: vm.LaunchTime?.toISOString() ?? null,
    expiresAt: null,
  };
}

/** One EC2 instance per sandbox, reached on its private address. */
export function createAwsSandboxTransport(
  config: Config,
  // Without saved keys the SDK finds the server's own role.
  client = new EC2Client({
    region: config.region,
    ...(config.accessKeyId && config.secretAccessKey
      ? {
          credentials: {
            accessKeyId: config.accessKeyId,
            secretAccessKey: config.secretAccessKey,
          },
        }
      : {}),
  }),
): SandboxTransport {
  const owner = accountHash(config.deploymentId);
  const ec2 = <T>(send: (options: { abortSignal: AbortSignal }) => Promise<T>) =>
    send({ abortSignal: AbortSignal.timeout(30_000) }).catch((error: unknown) => {
      throw ec2Error(error);
    });

  async function instance(id: string): Promise<Instance> {
    if (/^i-[0-9a-f]+$/.test(id)) {
      const found = await ec2((options) =>
        client.send(new DescribeInstancesCommand({ InstanceIds: [id] }), options),
      );
      const vm = found.Reservations?.[0]?.Instances?.[0];
      if (
        vm &&
        tagOf(vm, OWNER_TAG) === owner &&
        vm.State?.Name !== "shutting-down" &&
        vm.State?.Name !== "terminated"
      )
        return vm;
    }
    throw new SandboxProviderError("not_found", "AWS sandbox not found.");
  }

  /** The instance once it is in a state an action can start from. */
  async function settled(id: string, deadline: number): Promise<Instance> {
    for (;;) {
      const vm = await instance(id);
      const state = vm.State?.Name;
      if (state !== "pending" && state !== "stopping") return vm;
      if (Date.now() >= deadline)
        throw new SandboxProviderError("timeout", `The AWS sandbox is still ${state}.`);
      await delay(2_000);
    }
  }

  type Guest = {
    exec: ReturnType<typeof createExecServerClient>;
    url: string;
    previewToken: string;
  };
  /** An instance keeps its private address and client token for life. */
  const guests = new Map<string, Guest>();
  const tokens = (launch: string) => ({
    execToken: execServerToken(config.secret, `aws:${owner}:${launch}`),
    previewToken: execServerToken(config.secret, `aws-preview:${owner}:${launch}`),
  });
  function guestOf(vm: Instance): Guest {
    if (!vm.PrivateIpAddress || !vm.ClientToken)
      throw new SandboxProviderError("provider", "The AWS sandbox has no private IPv4 address.");
    const url = `http://${vm.PrivateIpAddress}:${VM_EXEC_PORT}`;
    const { execToken, previewToken } = tokens(vm.ClientToken);
    const guest = { exec: createExecServerClient(url, execToken, "AWS"), url, previewToken };
    guests.set(vm.InstanceId!, guest);
    return guest;
  }
  const guest = async (id: string) => guests.get(id) ?? guestOf(await instance(id));
  async function ready(vm: Instance, deadline: number) {
    const { exec } = guestOf(vm);
    while (!(await exec.ready())) {
      if (Date.now() >= deadline)
        throw new SandboxProviderError(
          "timeout",
          `The AWS sandbox did not become reachable. Check that its image exists, that its subnet has outbound internet access and that GitTerm can reach it on TCP ${VM_EXEC_PORT}.`,
        );
      await delay(500);
    }
    return exec;
  }

  const terminate = (id: string) =>
    ec2((options) => client.send(new TerminateInstancesCommand({ InstanceIds: [id] }), options));

  /** EC2 can take a few seconds to know an instance it just started. */
  async function terminateNew(id: string) {
    for (let tries = 1; ; tries++) {
      try {
        return await terminate(id);
      } catch (error) {
        if (!(error instanceof SandboxProviderError && error.code === "not_found") || tries === 10)
          throw error;
        await delay(2_000);
      }
    }
  }

  /** The instance of a launch whose answer never arrived, if there is one. */
  async function findLaunch(launch: string) {
    for (let tries = 1; tries <= 10; tries++) {
      const found = await ec2((options) =>
        client.send(
          new DescribeInstancesCommand({ Filters: [{ Name: "client-token", Values: [launch] }] }),
          options,
        ),
      ).catch(() => undefined);
      const id = found?.Reservations?.[0]?.Instances?.[0]?.InstanceId;
      if (id) return id;
      await delay(2_000);
    }
    return undefined;
  }

  /** Hibernates the instance where it can, and stops it otherwise. */
  async function stop(vm: Instance) {
    const send = (Hibernate: boolean) =>
      ec2((options) =>
        client.send(
          new StopInstancesCommand({ InstanceIds: [vm.InstanceId!], Hibernate }),
          options,
        ),
      );
    if (!vm.HibernationOptions?.Configured) return void (await send(false));
    try {
      await send(true);
    } catch (error) {
      // EC2 refuses to hibernate for about two minutes after a launch.
      const refused =
        error instanceof SandboxProviderError && error.code === "provider" && error.providerCode;
      if (!refused) throw error;
      await send(false);
    }
  }

  const transport: SandboxTransport = {
    provider: "aws",
    ...PROFILE,
    async create(input) {
      validateLifetime(input.timeoutMs, PROFILE.capabilities.maxLifetimeMs);
      const image = input.template ?? DEFAULT_IMAGE;
      const machine = machineSchema.safeParse(input.machine ?? {});
      if (input.snapshot || !VM_IMAGE.test(image) || !machine.success)
        throw new SandboxProviderError("provider", "Invalid AWS image or machine options.");
      const { instanceType, diskGb, roleArn } = { ...MEDIUM, ...machine.data };

      const { InstanceTypes } = await ec2((options) =>
        client.send(
          new DescribeInstanceTypesCommand({ InstanceTypes: [instanceType as never] }),
          options,
        ),
      );
      const type = InstanceTypes?.[0];
      const arch = type?.ProcessorInfo?.SupportedArchitectures?.find(
        (name) => name === "x86_64" || name === "arm64",
      );
      if (!arch)
        throw new SandboxProviderError("provider", `${instanceType} can't run Linux sandboxes.`);
      const memoryMib = type?.MemoryInfo?.SizeInMiB ?? 0;
      const hibernates = type?.HibernationSupported === true && memoryMib < MAX_HIBERNATE_MIB;

      const launch = `gt-${randomUUID()}`;
      const tags = [
        { Key: OWNER_TAG, Value: owner },
        ...Object.entries(input.labels).map(([Key, Value]) => ({ Key, Value })),
      ];
      let id: string | undefined;
      try {
        const started = await ec2((options) =>
          client.send(
            new RunInstancesCommand({
              // The SDK's own retries repeat it, so they can't start a second instance.
              ClientToken: launch,
              MinCount: 1,
              MaxCount: 1,
              ImageId: AMI + arch,
              InstanceType: instanceType as never,
              HibernationOptions: { Configured: hibernates },
              BlockDeviceMappings: [
                {
                  DeviceName: "/dev/xvda",
                  Ebs: {
                    // Hibernation saves the memory to this disk.
                    VolumeSize: diskGb! + (hibernates ? Math.ceil(memoryMib / 1024) : 0),
                    VolumeType: "gp3",
                    Encrypted: true,
                    DeleteOnTermination: true,
                  },
                },
              ],
              NetworkInterfaces: [
                {
                  DeviceIndex: 0,
                  SubnetId: config.subnetId,
                  Groups: [config.securityGroupId],
                  AssociatePublicIpAddress: false,
                },
              ],
              // A container is one hop further than the host, so one hop keeps it out.
              MetadataOptions: {
                HttpTokens: "required",
                HttpPutResponseHopLimit: roleArn ? 2 : 1,
              },
              ...(roleArn ? { IamInstanceProfile: { Name: roleArn.split("/").at(-1) } } : {}),
              TagSpecifications: (["instance", "volume"] as const).map((ResourceType) => ({
                ResourceType,
                Tags: tags,
              })),
              UserData: Buffer.from(
                vmStartup({
                  image,
                  ...tokens(launch),
                  root: ROOT,
                  prepare: prepare(image),
                  allowMetadata: Boolean(roleArn),
                  allowPrivateNetwork: config.allowPrivateNetwork,
                  keepEnv: true,
                }),
              ).toString("base64"),
            }),
            options,
          ),
        );
        const vm = started.Instances![0]!;
        id = vm.InstanceId!;
        const exec = await ready({ ...vm, ClientToken: launch }, Date.now() + READY_MS);
        if (input.env && Object.keys(input.env).length)
          await exec.writeFile(VM_EXEC_ENV_FILE, Buffer.from(JSON.stringify(input.env)));
        return { ...info(vm), state: "running" };
      } catch (error) {
        const refused = error instanceof SandboxProviderError && error.providerCode;
        if (!id && !refused) id = await findLaunch(launch);
        if (!id) throw error;
        guests.delete(id);
        return discardFailedCreate(terminateNew, id, error);
      }
    },
    async info(id) {
      try {
        return info(await instance(id));
      } catch (error) {
        if (!(error instanceof SandboxProviderError && error.code === "not_found")) throw error;
        return terminated(id);
      }
    },
    // GitTerm's database lists managed sandboxes.
    async list() {
      return [];
    },
    async destroy(id) {
      guests.delete(id);
      try {
        await instance(id);
        await terminate(id);
      } catch (error) {
        if (!(error instanceof SandboxProviderError && error.code === "not_found")) throw error;
      }
    },
    async pause(id) {
      const vm = await settled(id, Date.now() + READY_MS);
      if (vm.State?.Name === "running") await stop(vm);
    },
    async resume(id) {
      const deadline = Date.now() + READY_MS;
      const vm = await settled(id, deadline);
      try {
        if (vm.State?.Name === "stopped")
          await ec2((options) =>
            client.send(new StartInstancesCommand({ InstanceIds: [id] }), options),
          );
        await ready(vm, deadline);
      } catch (error) {
        // EC2 refused the start, so nothing runs.
        if (error instanceof SandboxProviderError && error.providerCode) throw error;
        // Stopped even if EC2 still reports it stopped: that can be out of date after a start, and
        // stopping a stopped instance does nothing.
        return stopFailedResume(async () => stop(await settled(id, Date.now() + READY_MS)), error);
      }
    },
    async run(id, command, options) {
      return (await guest(id)).exec.run(command, options);
    },
    async readFile(id, path) {
      return (await guest(id)).exec.readFile(path);
    },
    async writeFile(id, path, data) {
      await (await guest(id)).exec.writeFile(path, data);
    },
    async preview(id, port) {
      if (!Number.isInteger(port) || port < 1 || port > 65535 || port === VM_EXEC_PORT)
        throw new SandboxProviderError("provider", "Invalid AWS sandbox preview port.");
      const { url, previewToken } = await guest(id);
      return {
        url: `${url}/`,
        headers: { "x-gitterm-token": previewToken, "x-gitterm-port": String(port) },
      };
    },
  };
  return transport;
}
