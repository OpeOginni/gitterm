import { EXEC_SERVER_SOURCE } from "@gitterm/agent-runtime/sandbox/exec-server";

export const GCP_FIREWALL_TAG = "gitterm-sandbox";
export const GCP_EXEC_PORT = 39087;
export const GCP_EXEC_ENV_FILE = "/run/gitterm/exec-env.json";

export function gcpStartup(image: string, execToken: string, previewToken: string): string {
  const config = Buffer.from(
    [
      `GITTERM_EXEC_TOKEN=${execToken}`,
      `GITTERM_PREVIEW_TOKEN=${previewToken}`,
      `GITTERM_EXEC_ENV_FILE=${GCP_EXEC_ENV_FILE}`,
      `PORT=${GCP_EXEC_PORT}`,
    ].join("\n") + "\n",
  ).toString("base64");
  const source = Buffer.from(EXEC_SERVER_SOURCE).toString("base64");
  // COS supplies Docker. The container's writable layer lives on the VM boot disk.
  // Set the egress guard before starting any user process (also after a cold reboot).
  return `#!/bin/bash
set -euo pipefail
umask 077
root=/mnt/stateful_partition/gitterm
mkdir -p "$root"
printf %s '${config}' | base64 -d > "$root/env"
printf %s '${source}' | base64 -d > "$root/exec.js"
chmod 644 "$root/exec.js"
systemctl start docker

iptables -w -N GITTERM-EGRESS 2>/dev/null || true
iptables -w -F GITTERM-EGRESS
iptables -w -A GITTERM-EGRESS -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
# Every non-public range a VPC subnet can use, plus loopback, link-local and multicast.
for cidr in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 \\
  192.0.0.0/24 192.0.2.0/24 192.168.0.0/16 198.18.0.0/15 198.51.100.0/24 203.0.113.0/24 224.0.0.0/3; do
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
    --security-opt no-new-privileges --init --env-file "$root/env" \\
    --dns 8.8.8.8 --dns 8.8.4.4 \\
    --env HOME=/home/node --workdir /home/node \\
    --tmpfs /run/gitterm:rw,noexec,nosuid,nodev,size=16m,uid=1000,gid=1000,mode=0700 \\
    --publish "0.0.0.0:${GCP_EXEC_PORT}:${GCP_EXEC_PORT}" \\
    --mount "type=bind,source=$root/exec.js,target=/gitterm-exec.js,readonly" \\
    --entrypoint node '${image}' /gitterm-exec.js
fi
`;
}
