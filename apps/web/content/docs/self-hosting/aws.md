---
title: AWS sandboxes
description: Run GitTerm workspaces and sandboxes on private EC2 instances in your own AWS account.
nav: AWS
---

GitTerm starts one EC2 instance per sandbox or workspace, in a subnet you choose. Your AWS account pays for it. Each one keeps its disk, and most can hibernate with their memory and pick up where they left off. They have no public IP address and no SSH key.

It works through a self-hosted server only. There is no own-key mode.

## 1. Prepare your account

You need:

- **A private subnet with outbound internet access**, normally through a [NAT gateway](https://docs.aws.amazon.com/vpc/latest/userguide/vpc-nat-gateway.html). The GitTerm server, worker and proxy must reach its private addresses, so run them in the same VPC or a connected one.
- **A security group** that allows TCP `39087` from GitTerm only, and all outbound traffic.
- **An identity for the GitTerm server and worker** with the policy below. On AWS, attach an IAM role to the machine or task that runs them. Elsewhere, create an IAM user with an access key.

Create the security group, with GitTerm's own private address as the source:

```sh
group=$(aws ec2 create-security-group --vpc-id vpc-0abc --group-name gitterm-sandboxes \
  --description "GitTerm sandboxes" --query GroupId --output text)
aws ec2 authorize-security-group-ingress --group-id "$group" \
  --protocol tcp --port 39087 --cidr 10.0.0.5/32
```

Attach this policy to GitTerm's identity. Fill in your subnet and security group:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["ec2:DescribeInstances", "ec2:DescribeInstanceTypes"],
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": "ssm:GetParameters",
      "Resource": "arn:aws:ssm:*:*:parameter/aws/service/ami-amazon-linux-latest/*"
    },
    {
      "Effect": "Allow",
      "Action": "ec2:RunInstances",
      "Resource": [
        "arn:aws:ec2:*::image/ami-*",
        "arn:aws:ec2:*:*:network-interface/*",
        "arn:aws:ec2:*:*:subnet/subnet-0abc",
        "arn:aws:ec2:*:*:security-group/sg-0abc"
      ]
    },
    {
      "Effect": "Allow",
      "Action": "ec2:RunInstances",
      "Resource": ["arn:aws:ec2:*:*:instance/*", "arn:aws:ec2:*:*:volume/*"],
      "Condition": { "Null": { "aws:RequestTag/gitterm_deployment": "false" } }
    },
    {
      "Effect": "Allow",
      "Action": "ec2:CreateTags",
      "Resource": ["arn:aws:ec2:*:*:instance/*", "arn:aws:ec2:*:*:volume/*"],
      "Condition": { "StringEquals": { "ec2:CreateAction": "RunInstances" } }
    },
    {
      "Effect": "Allow",
      "Action": ["ec2:StartInstances", "ec2:StopInstances", "ec2:TerminateInstances"],
      "Resource": "arn:aws:ec2:*:*:instance/*",
      "Condition": { "Null": { "aws:ResourceTag/gitterm_deployment": "false" } }
    },
    {
      "Effect": "Allow",
      "Action": "iam:PassRole",
      "Resource": "arn:aws:iam::*:role/gitterm-access-*",
      "Condition": { "StringEquals": { "iam:PassedToService": "ec2.amazonaws.com" } }
    }
  ]
}
```

It can start, stop and delete only instances that carry the `gitterm_deployment` tag. Leave out the last statement if you don't use [access profiles](#access-profiles). If your account encrypts disks with its own KMS key by default, GitTerm's identity also needs [access to that key](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-encryption-requirements.html).

## 2. Add AWS to GitTerm

1. In **Admin → Cloud providers**, open **AWS**.
2. Enter the **Region**, **Subnet ID** and **Security group ID**. Leave both access key fields empty to use the server's IAM role.
3. Save, then turn on **Available to users**.

For a second region, choose **Add provider** with the key `aws` and its own name.

These machines come preset. The disk is extra to the space hibernation needs.

| Name      | vCPU / GiB | Instance type | Disk   |
| --------- | ---------- | ------------- | ------ |
| `small`   | 2 / 8      | `m7i.large`   | 20 GiB |
| `medium`  | 4 / 16     | `m7i.xlarge`  | 40 GiB |
| `large`   | 8 / 32     | `m7i.2xlarge` | 40 GiB |
| `xlarge`  | 16 / 64    | `m7i.4xlarge` | 40 GiB |
| `2xlarge` | 32 / 128   | `m7i.8xlarge` | 40 GiB |

Add others under **Machine sizes**. Any Linux instance type works, Intel, AMD or Graviton, as long as your subnet's Availability Zone offers it. A new AWS account often has a [limit of a few vCPUs](https://docs.aws.amazon.com/ec2/latest/instancetypes/ec2-instance-quotas.html) at once, so raise that first.

## Access profiles

By default a workspace has no AWS access at all. An access profile lets users give one an IAM role, for example to read build artifacts from S3. Every user of the provider can pick every profile, so add only roles you mean to share.

The role must trust EC2, have an instance profile of the same name, and have a name that starts with `gitterm-access-`. The IAM console does the first two when you create a role for EC2. With the CLI:

```sh
name=gitterm-access-builds
aws iam create-role --role-name $name --assume-role-policy-document \
  '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ec2.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
aws iam create-instance-profile --instance-profile-name $name
aws iam add-role-to-instance-profile --instance-profile-name $name --role-name $name
```

Attach the permissions the agent needs, then add the role's ARN under **Access profiles**. **View policy** shows a small policy that lets the agent see what it may do, with Amazon Bedrock as an option.

The AWS CLI isn't installed. To add it to every workspace, put this in the provider's default setup script:

```sh
curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-$(uname -m).zip" -o /tmp/aws.zip
unzip -q /tmp/aws.zip -d /tmp && /tmp/aws/install -i ~/.local/aws-cli -b ~/.local/bin
```

In the SDK, pass `provider: { type: "aws", accessProfile: "<profile id>" }`. `client.catalog.workspaceOptions()` lists the ids. Plain sandboxes don't get a role.

## Pause and resume

Pausing hibernates the instance, so memory and running processes come back too. Otherwise it stops normally: files and environment settings are kept, and the agent starts again on resume. That happens when:

- the instance type can't hibernate, or has 150 GiB of memory or more
- it was paused within about two minutes of starting
- AWS couldn't finish hibernating

AWS doesn't support keeping an instance hibernated for more than 60 days. Resume older ones once to be safe.

A paused instance costs only its disk. Deleting a sandbox deletes its instance and disk. Keep the GitTerm worker running, because nothing else stops idle instances.

## Security

- Sandboxes can't open connections to private addresses, so they can't reach each other, GitTerm or your other servers. Public addresses stay reachable. To let agents use an internal database or registry, turn on **Let sandboxes reach your private network** in the provider. Sandboxes started after that also use your VPC's DNS, and your security groups and network rules decide what they can reach, so allow only what they need.
- The metadata address is blocked unless the workspace has an access profile. Metadata needs IMDSv2 tokens either way.
- With an access profile, the agent can read its instance's metadata. That includes the startup script, which holds the keys to this sandbox's own command server and nothing else. Environment values and other sandboxes' keys are never in it.
- Anyone in your AWS account with `ec2:DescribeInstanceAttribute` can read those keys too. With access to the subnet they could run commands in that sandbox. Use a separate AWS account if that matters to you.
- Environment values are kept on the instance's encrypted disk, so a normal stop doesn't lose them.

Don't change the region or subnet, or rotate GitTerm's internal API key, while sandboxes exist. To find leftovers, search EC2 for the `gitterm_deployment` tag.

## Upgrade from ECS

Older versions ran AWS workspaces on ECS Fargate. The new version can't reach or delete those, so the upgrade stops before changing the database while any are left.

1. Before you upgrade, delete every AWS workspace and sandbox in GitTerm, for all users. Keep the worker running until their cleanup finishes.
2. Open each AWS provider and choose **Delete** to remove its load balancer, EFS and other resources. If you already upgraded, delete the `gitterm-<region>` stack in CloudFormation instead.
3. Upgrade, then follow this page. Replace the old IAM policy.

An AWS provider you kept shows **Needs setup** and stays off until you add a subnet and security group. Its region, keys and access profiles are kept, but each profile's role has to trust EC2 now.

### If the upgrade stops

The `server` log says `AWS workspaces still have ECS resources or a pending deletion` and lists their IDs. Nothing in the database has changed. Start the version you ran before (set `GITTERM_IMAGE_TAG`), finish step 1, then upgrade again.

If GitTerm can't delete one, for example because its AWS account is closed, first check in AWS that its ECS service, load balancer rules and EFS access point are gone. Back up the database, then clear that workspace by its ID:

```sql
BEGIN;
UPDATE usage_session SET stopped_at = now(), stop_source = 'error'
  WHERE workspace_id = '<workspace id>' AND stopped_at IS NULL;
DELETE FROM workspace_termination WHERE workspace_id = '<workspace id>';
UPDATE workspace SET status = 'terminated', terminated_at = coalesce(terminated_at, now()),
  auth_version = auth_version + 1, external_instance_id = '', upstream_url = NULL, updated_at = now()
  WHERE id = '<workspace id>';
COMMIT;
```

GitTerm forgets the workspace after this. Anything left in AWS keeps billing until you remove it there.
