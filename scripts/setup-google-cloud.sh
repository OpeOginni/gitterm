#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: bash scripts/setup-google-cloud.sh PROJECT ZONE SUBNET GITTERM_SOURCE_CIDR SERVICE_ACCOUNT

Uses an existing IPv4 subnet with internet egress (normally Cloud NAT).
GITTERM_SOURCE_CIDR is the private IPv4 /32 or subnet of the GitTerm server,
worker and proxy. SERVICE_ACCOUNT is the existing GitTerm runtime identity.
Creates a project IAM role, limited by an IAM condition to VMs and disks named
gt-..., and a tagged TCP 39087 ingress rule. It does not create service account
keys, add external VM IPs, or modify existing firewall rules.
EOF
}

if [[ $# == 1 && $1 == --help ]]; then usage; exit 0; fi
if [[ $# != 5 ]]; then usage >&2; exit 2; fi
project=$1 zone=$2 subnet=$3 source=$4 identity=$5
if [[ ! $zone =~ ^[a-z][a-z0-9-]+[0-9]-[a-z]$ ||
      ! $source =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}/(1[6-9]|2[0-9]|3[0-2])$ ||
      ! $identity =~ ^[a-z0-9-]+@[a-z0-9.-]+\.gserviceaccount\.com$ ]]; then
  echo "Use a Compute Engine zone, a narrow IPv4 source CIDR (/16 through /32), and a service account email." >&2
  exit 2
fi
region=${zone%-*}
gcloud services enable compute.googleapis.com --project "$project"
network=$(gcloud compute networks subnets describe "$subnet" --project "$project" \
  --region "$region" --format='value(network.basename())')
[[ -n $network ]]

role=gittermSandboxOperator
permissions=compute.disks.create,compute.disks.delete,compute.instances.create,compute.instances.delete,compute.instances.get,compute.instances.list,compute.instances.resume,compute.instances.setLabels,compute.instances.setMetadata,compute.instances.setTags,compute.instances.start,compute.instances.suspend,compute.subnetworks.use,compute.zoneOperations.get
if gcloud iam roles describe "$role" --project "$project" >/dev/null 2>&1; then
  gcloud iam roles update "$role" --project "$project" --permissions "$permissions"
else
  gcloud iam roles create "$role" --project "$project" --title "GitTerm Sandbox Operator" \
    --permissions "$permissions" --stage GA
fi
# Only GitTerm's own VMs and disks (named gt-...): other VMs in the project stay out of reach.
member="serviceAccount:$identity" binding="projects/$project/roles/$role"
gcloud projects remove-iam-policy-binding "$project" --member "$member" --role "$binding" \
  --condition=None --quiet >/dev/null 2>&1 || true
gcloud projects add-iam-policy-binding "$project" --member "$member" --role "$binding" --quiet \
  --condition="title=GitTerm sandboxes only,expression=(resource.type != 'compute.googleapis.com/Instance' || resource.name.extract('/instances/{name}').startsWith('gt-')) && (resource.type != 'compute.googleapis.com/Disk' || resource.name.extract('/disks/{name}').startsWith('gt-'))" \
  >/dev/null

rule="gitterm-sandbox-${network}-ingress"
if gcloud compute firewall-rules describe "$rule" --project "$project" >/dev/null 2>&1; then
  echo "Firewall rule $rule already exists. Verify that it only permits the GitTerm source CIDR:"
  gcloud compute firewall-rules describe "$rule" --project "$project" \
    --format='yaml(network,allowed,sourceRanges,targetTags)'
else
  gcloud compute firewall-rules create "$rule" --project "$project" --network "$network" \
    --direction INGRESS --allow tcp:39087 --source-ranges "$source" \
    --target-tags gitterm-sandbox
fi

printf '\nIn GitTerm → Admin → Providers → Google Cloud, enter:\n  Project ID: %s\n  Zone: %s\n  Subnet: %s\n' \
  "$project" "$zone" "$subnet"
