import { EXEC_SERVER_SOURCE } from "@gitterm/agent-runtime/sandbox/exec-server";

export const VM_EXEC_PORT = 39087;
export const VM_EXEC_ENV_FILE = "/run/gitterm/exec-env.json";
/** Safe to quote in the startup script. */
export const VM_IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;

/**
 * The script a sandbox VM runs at every boot: Docker, a guard that keeps the sandbox away from
 * private networks, and one container with the command server.
 */
export function vmStartup(options: {
  image: string;
  execToken: string;
  previewToken: string;
  /** A host directory that survives a reboot. */
  root: string;
  /** Shell lines that run first, each ending in a newline. */
  prepare?: string;
  /** Lets the sandbox read the VM's cloud credentials. */
  allowMetadata?: boolean;
  /** Lets the sandbox reach the company's own network, and use its DNS. */
  allowPrivateNetwork?: boolean;
  /** Keeps the sandbox's environment on the disk, so a cold start still has it. */
  keepEnv?: boolean;
}): string {
  const { root, prepare = "" } = options;
  const config = Buffer.from(
    [
      `GITTERM_EXEC_TOKEN=${options.execToken}`,
      `GITTERM_PREVIEW_TOKEN=${options.previewToken}`,
      `GITTERM_EXEC_ENV_FILE=${VM_EXEC_ENV_FILE}`,
      `PORT=${VM_EXEC_PORT}`,
    ].join("\n") + "\n",
  ).toString("base64");
  const source = Buffer.from(EXEC_SERVER_SOURCE).toString("base64");
  const metadata = options.allowMetadata
    ? "iptables -w -A GITTERM-EGRESS -d 169.254.169.254/32 -p tcp --dport 80 -j RETURN\n"
    : "";
  const privateRanges = options.allowPrivateNetwork
    ? ""
    : "10.0.0.0/8 100.64.0.0/10 172.16.0.0/12 192.168.0.0/16 ";
  const dns = options.allowPrivateNetwork ? "" : "--dns 8.8.8.8 --dns 8.8.4.4 ";
  const makeRun = options.keepEnv ? 'install -d -m 700 -o 1000 -g 1000 "$root/run"\n' : "";
  const run = options.keepEnv
    ? '--mount "type=bind,source=$root/run,target=/run/gitterm"'
    : "--tmpfs /run/gitterm:rw,noexec,nosuid,nodev,size=16m,uid=1000,gid=1000,mode=0700";
  // The container's writable layer lives on the VM boot disk.
  // Set the egress guard before starting any user process (also after a cold reboot).
  return `#!/bin/bash
set -euo pipefail
umask 077
${prepare}root=${root}
mkdir -p "$root"
${makeRun}printf %s '${config}' | base64 -d > "$root/env"
printf %s '${source}' | base64 -d > "$root/exec.js"
chmod 644 "$root/exec.js"
systemctl start docker

iptables -w -N GITTERM-EGRESS 2>/dev/null || true
iptables -w -F GITTERM-EGRESS
iptables -w -A GITTERM-EGRESS -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
${metadata}# Every non-public range a VPC subnet can use, plus loopback, link-local and multicast.
for cidr in ${privateRanges}0.0.0.0/8 127.0.0.0/8 169.254.0.0/16 192.0.0.0/24 192.0.2.0/24 \\
  198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/3; do
  iptables -w -A GITTERM-EGRESS -d "$cidr" -j REJECT
done
iptables -w -C DOCKER-USER -i docker0 -j GITTERM-EGRESS ||
  iptables -w -I DOCKER-USER 1 -i docker0 -j GITTERM-EGRESS
iptables -w -C INPUT -i docker0 -j REJECT ||
  iptables -w -I INPUT 1 -i docker0 -j REJECT

if docker container inspect gitterm >/dev/null 2>&1; then
  docker start gitterm >/dev/null
else
  docker run --detach --name gitterm --user 1000:1000 --cap-drop ALL \\
    --security-opt no-new-privileges --init --env-file "$root/env" ${dns}\\
    --env HOME=/home/node --workdir /home/node \\
    ${run} \\
    --publish "0.0.0.0:${VM_EXEC_PORT}:${VM_EXEC_PORT}" \\
    --mount "type=bind,source=$root/exec.js,target=/gitterm-exec.js,readonly" \\
    --entrypoint node '${options.image}' /gitterm-exec.js
fi
`;
}
