import { z } from "zod";
import { awsAccessProfileSchema } from "./aws-access";

export const providerCategoryEnum = z.enum(["compute", "sandbox", "both"]);
export const fieldTypeEnum = z.enum(["text", "password", "number", "select", "url", "boolean"]);
export const DEFAULT_RAILWAY_API_URL = "https://backboard.railway.app/graphql/v2";

export interface ProviderConfigField {
  fieldName: string;
  fieldLabel: string;
  fieldType: z.infer<typeof fieldTypeEnum>;
  isRequired: boolean;
  isEncrypted: boolean;
  defaultValue?: string;
  options?: Array<{ value: string; label: string }>;
  validationRules?: {
    min?: number;
    max?: number;
    regex?: string;
  };
  sortOrder: number;
}

export interface ProviderDefinition {
  name: string;
  displayName: string;
  category: z.infer<typeof providerCategoryEnum>;
  configSchema: z.ZodSchema;
  fields: ProviderConfigField[];
  /** Non-secret structured fields managed by dedicated admin interfaces. */
  metadataFields?: string[];
}

/** Providers whose users can connect their own compute account with OAuth. */
export const OAUTH_SANDBOX_PROVIDERS = ["boat", "instabox"] as const;
export type OAuthSandboxProviderKey = (typeof OAUTH_SANDBOX_PROVIDERS)[number];
export function isOAuthSandboxProvider(key: string): key is OAuthSandboxProviderKey {
  return (OAUTH_SANDBOX_PROVIDERS as readonly string[]).includes(key);
}

const oauthClientSchema = {
  oauthClientId: z.string().optional(),
  oauthClientSecret: z.string().optional(),
};

/** The deployment's own API key, a user OAuth app, or both. */
function requireApiKeyOrOAuthClient<
  T extends z.ZodObject<{ apiKey: z.ZodOptional<z.ZodString> } & typeof oauthClientSchema>,
>(schema: T) {
  return schema.refine((config) => Boolean(config.apiKey?.trim() || config.oauthClientId?.trim()), {
    message: "Provide either an API key or an OAuth client ID.",
    path: ["apiKey"],
  });
}

function oauthClientFields(sortOrder: number): ProviderConfigField[] {
  return [
    {
      fieldName: "oauthClientId",
      fieldLabel: "OAuth client ID (lets users connect their own account)",
      fieldType: "text",
      isRequired: false,
      isEncrypted: false,
      sortOrder,
    },
    {
      fieldName: "oauthClientSecret",
      fieldLabel: "OAuth client secret (confidential apps)",
      fieldType: "password",
      isRequired: false,
      isEncrypted: true,
      sortOrder: sortOrder + 1,
    },
  ];
}

export const PROVIDER_DEFINITIONS: Record<string, ProviderDefinition> = {
  railway: {
    name: "railway",
    displayName: "Railway",
    category: "compute",
    configSchema: z.object({
      apiUrl: z.url("Must be a valid URL").default(DEFAULT_RAILWAY_API_URL),
      apiToken: z.string().min(1, "API token is required"),
      projectId: z.string().min(1, "Project ID is required"),
      environmentId: z.string().min(1, "Environment ID is required"),
      defaultRegion: z.string().optional(),
      publicRailwayDomains: z.boolean().optional(),
    }),
    fields: [
      {
        fieldName: "apiUrl",
        fieldLabel: "API URL",
        fieldType: "url",
        isRequired: false,
        isEncrypted: false,
        defaultValue: DEFAULT_RAILWAY_API_URL,
        sortOrder: 1,
      },
      {
        fieldName: "apiToken",
        fieldLabel: "API Token",
        fieldType: "password",
        isRequired: true,
        isEncrypted: true,
        sortOrder: 2,
      },
      {
        fieldName: "projectId",
        fieldLabel: "Project ID",
        fieldType: "text",
        isRequired: true,
        isEncrypted: false,
        sortOrder: 3,
      },
      {
        fieldName: "environmentId",
        fieldLabel: "Environment ID",
        fieldType: "text",
        isRequired: true,
        isEncrypted: false,
        sortOrder: 4,
      },
      {
        fieldName: "defaultRegion",
        fieldLabel: "Default Region",
        fieldType: "select",
        isRequired: false,
        isEncrypted: false,
        defaultValue: "us-east4-eqdc4a",
        options: [
          { value: "us-east4-eqdc4a", label: "US East Metal (Virginia)" },
          { value: "us-west2", label: "US West Metal (California)" },
          { value: "europe-west4-drams3a", label: "EU West Metal (Amsterdam)" },
          {
            value: "asia-southeast1-eqsg3a",
            label: "Southeast Asia Metal (Singapore)",
          },
        ],
        sortOrder: 5,
      },
      {
        fieldName: "publicRailwayDomains",
        fieldLabel: "Public Railway Domains",
        fieldType: "boolean",
        isRequired: false,
        isEncrypted: false,
        sortOrder: 6,
      },
    ],
  },

  aws: {
    name: "aws",
    metadataFields: ["accessProfiles"],
    displayName: "AWS",
    category: "compute",
    configSchema: z.object({
      accessKeyId: z.string().min(1, "Access key ID is required"),
      secretAccessKey: z.string().min(1, "Secret access key is required"),
      defaultRegion: z.string().min(1, "Default region is required"),
      clusterArn: z.string().min(1, "ECS cluster ARN is required"),
      vpcId: z.string().min(1, "VPC ID is required"),
      subnetIds: z.string().min(1, "At least one subnet ID is required"),
      securityGroupIds: z.string().min(1, "At least one security group ID is required"),
      albListenerArn: z.string().min(1, "ALB listener ARN is required"),
      albBaseUrl: z.url("Must be a valid URL"),
      taskExecutionRoleArn: z.string().min(1, "Task execution role ARN is required"),
      taskRoleArn: z.string().min(1, "Task role ARN is required"),
      accessProfiles: z.array(awsAccessProfileSchema).max(50).optional(),
      assignPublicIp: z.boolean().optional(),
      publicSshEnabled: z.boolean().optional(),
      efsFileSystemId: z.string().optional(),
      logGroupName: z.string().optional(),
    }),
    fields: [
      {
        fieldName: "accessKeyId",
        fieldLabel: "Access Key ID",
        fieldType: "text",
        isRequired: true,
        isEncrypted: true,
        sortOrder: 1,
      },
      {
        fieldName: "secretAccessKey",
        fieldLabel: "Secret Access Key",
        fieldType: "password",
        isRequired: true,
        isEncrypted: true,
        sortOrder: 2,
      },
      {
        fieldName: "defaultRegion",
        fieldLabel: "Default Region",
        fieldType: "text",
        isRequired: true,
        isEncrypted: false,
        defaultValue: "us-east-1",
        sortOrder: 3,
      },
      {
        fieldName: "clusterArn",
        fieldLabel: "ECS Cluster ARN",
        fieldType: "text",
        isRequired: true,
        isEncrypted: false,
        sortOrder: 4,
      },
      {
        fieldName: "vpcId",
        fieldLabel: "VPC ID",
        fieldType: "text",
        isRequired: true,
        isEncrypted: false,
        sortOrder: 5,
      },
      {
        fieldName: "subnetIds",
        fieldLabel: "Subnet IDs",
        fieldType: "text",
        isRequired: true,
        isEncrypted: false,
        sortOrder: 6,
      },
      {
        fieldName: "securityGroupIds",
        fieldLabel: "Security Group IDs",
        fieldType: "text",
        isRequired: true,
        isEncrypted: false,
        sortOrder: 7,
      },
      {
        fieldName: "albListenerArn",
        fieldLabel: "ALB Listener ARN",
        fieldType: "text",
        isRequired: true,
        isEncrypted: false,
        sortOrder: 8,
      },
      {
        fieldName: "albBaseUrl",
        fieldLabel: "ALB Base URL",
        fieldType: "url",
        isRequired: true,
        isEncrypted: false,
        sortOrder: 9,
      },
      {
        fieldName: "taskExecutionRoleArn",
        fieldLabel: "Task Execution Role ARN",
        fieldType: "text",
        isRequired: true,
        isEncrypted: false,
        sortOrder: 10,
      },
      {
        fieldName: "taskRoleArn",
        fieldLabel: "Task Role ARN",
        fieldType: "text",
        isRequired: true,
        isEncrypted: false,
        sortOrder: 11,
      },
      {
        fieldName: "assignPublicIp",
        fieldLabel: "Assign Public IP",
        fieldType: "boolean",
        isRequired: false,
        isEncrypted: false,
        sortOrder: 12,
      },
      {
        fieldName: "publicSshEnabled",
        fieldLabel: "Allow Public SSH",
        fieldType: "boolean",
        isRequired: false,
        isEncrypted: false,
        sortOrder: 13,
      },
      {
        fieldName: "efsFileSystemId",
        fieldLabel: "EFS File System ID",
        fieldType: "text",
        isRequired: false,
        isEncrypted: false,
        sortOrder: 14,
      },
      {
        fieldName: "logGroupName",
        fieldLabel: "CloudWatch Log Group",
        fieldType: "text",
        isRequired: false,
        isEncrypted: false,
        sortOrder: 15,
      },
    ],
  },

  e2b: {
    name: "e2b",
    displayName: "E2B",
    category: "sandbox",
    configSchema: z.object({
      apiKey: z.string().min(1, "API KEY is required"),
      webhookSecret: z.string().min(1, "Webhook secret is required"),
    }),
    fields: [
      {
        fieldName: "apiKey",
        fieldLabel: "API Key",
        fieldType: "password",
        isRequired: true,
        isEncrypted: true,
        sortOrder: 1,
      },
      {
        fieldName: "webhookSecret",
        fieldLabel: "Webhook Secret",
        fieldType: "password",
        isRequired: true,
        isEncrypted: true,
        sortOrder: 2,
      },
    ],
  },
  daytona: {
    name: "daytona",
    displayName: "Daytona",
    category: "sandbox",
    configSchema: z.object({
      apiKey: z.string().min(1, "API KEY is required"),
      defaultTargetRegion: z.enum(["us", "eu"], "region of eu or us is required"),
      webhookSecret: z.string().optional(),
      // Daytona Tier 1/2 orgs lock sandbox egress to an allowlist, so
      // workspaces cannot call the gitterm API. Off by default; only enable
      // on Tier 3+ orgs, where the normal push-based flows work.
      tier3NetworkAccess: z.boolean().optional(),
    }),
    fields: [
      {
        fieldName: "apiKey",
        fieldLabel: "API Key",
        fieldType: "password",
        isRequired: true,
        isEncrypted: true,
        sortOrder: 1,
      },
      {
        fieldName: "defaultTargetRegion",
        fieldLabel: "Default Target Region",
        fieldType: "select",
        options: [
          { value: "us", label: "United States" },
          { value: "eu", label: "Europe" },
        ],
        isRequired: true,
        isEncrypted: false,
        sortOrder: 2,
      },
      {
        fieldName: "webhookSecret",
        fieldLabel: "Webhook Signing Secret",
        fieldType: "password",
        isRequired: false,
        isEncrypted: true,
        sortOrder: 3,
      },
      {
        fieldName: "tier3NetworkAccess",
        fieldLabel: "Tier 3+ organization (sandboxes have unrestricted network access)",
        fieldType: "boolean",
        isRequired: false,
        isEncrypted: false,
        sortOrder: 4,
      },
    ],
  },
  vercel: {
    name: "vercel",
    displayName: "Vercel Sandbox",
    category: "sandbox",
    configSchema: z.object({
      apiToken: z.string().min(1, "API token is required"),
      teamId: z.string().min(1, "Team ID is required"),
      projectId: z.string().min(1, "Project ID is required"),
    }),
    fields: [
      {
        fieldName: "apiToken",
        fieldLabel: "API Token",
        fieldType: "password",
        isRequired: true,
        isEncrypted: true,
        sortOrder: 1,
      },
      {
        fieldName: "teamId",
        fieldLabel: "Team ID",
        fieldType: "text",
        isRequired: true,
        isEncrypted: false,
        sortOrder: 2,
      },
      {
        fieldName: "projectId",
        fieldLabel: "Project ID",
        fieldType: "text",
        isRequired: true,
        isEncrypted: false,
        sortOrder: 3,
      },
    ],
  },
  boat: {
    name: "boat",
    displayName: "Boat",
    category: "sandbox",
    configSchema: requireApiKeyOrOAuthClient(
      z.object({
        apiKey: z.string().optional(),
        webhookSecret: z.string().optional(),
        ...oauthClientSchema,
      }),
    ),
    fields: [
      {
        fieldName: "apiKey",
        fieldLabel: "Boat API key (optional with OAuth)",
        fieldType: "password",
        isRequired: false,
        isEncrypted: true,
        sortOrder: 1,
      },
      {
        fieldName: "webhookSecret",
        fieldLabel: "Webhook Signing Secret",
        fieldType: "password",
        isRequired: false,
        isEncrypted: true,
        sortOrder: 2,
      },
      ...oauthClientFields(3),
    ],
  },
  gcp: {
    name: "gcp",
    displayName: "Google Cloud",
    category: "both",
    configSchema: z.object({
      projectId: z
        .string()
        .trim()
        .regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
      zone: z
        .string()
        .trim()
        .regex(/^[a-z][a-z0-9-]+[0-9]-[a-z]$/),
      subnet: z
        .string()
        .trim()
        .regex(/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/),
    }),
    fields: [
      {
        fieldName: "projectId",
        fieldLabel: "Google Cloud project ID",
        fieldType: "text",
        isRequired: true,
        isEncrypted: false,
        sortOrder: 1,
      },
      {
        fieldName: "zone",
        fieldLabel: "Compute Engine zone",
        fieldType: "text",
        isRequired: true,
        isEncrypted: false,
        sortOrder: 2,
      },
      {
        fieldName: "subnet",
        fieldLabel: "VPC subnet name",
        fieldType: "text",
        isRequired: true,
        isEncrypted: false,
        sortOrder: 3,
      },
    ],
  },
  exedev: {
    name: "exedev",
    displayName: "exe.dev",
    category: "sandbox",
    configSchema: z.object({
      apiToken: z.string().min(1, "Automation API token is required"),
    }),
    fields: [
      {
        fieldName: "apiToken",
        fieldLabel: "Automation API Token",
        fieldType: "password",
        isRequired: true,
        isEncrypted: true,
        sortOrder: 1,
      },
    ],
  },
  blaxel: {
    name: "blaxel",
    displayName: "Blaxel",
    category: "sandbox",
    configSchema: z.object({
      workspace: z.string().min(1, "Workspace is required"),
      apiKey: z.string().min(1, "API key is required"),
      region: z.string().optional(),
    }),
    fields: [
      {
        fieldName: "workspace",
        fieldLabel: "Workspace",
        fieldType: "text",
        isRequired: true,
        isEncrypted: false,
        sortOrder: 1,
      },
      {
        fieldName: "apiKey",
        fieldLabel: "API Key",
        fieldType: "password",
        isRequired: true,
        isEncrypted: true,
        sortOrder: 2,
      },
      {
        fieldName: "region",
        fieldLabel: "Region",
        fieldType: "text",
        isRequired: false,
        isEncrypted: false,
        sortOrder: 3,
      },
    ],
  },
  modal: {
    name: "modal",
    displayName: "Modal",
    category: "sandbox",
    configSchema: z.object({
      tokenId: z.string().min(1, "Token ID is required"),
      tokenSecret: z.string().min(1, "Token secret is required"),
      environment: z.string().optional(),
    }),
    fields: [
      {
        fieldName: "tokenId",
        fieldLabel: "Token ID",
        fieldType: "text",
        isRequired: true,
        isEncrypted: false,
        sortOrder: 1,
      },
      {
        fieldName: "tokenSecret",
        fieldLabel: "Token Secret",
        fieldType: "password",
        isRequired: true,
        isEncrypted: true,
        sortOrder: 2,
      },
      {
        fieldName: "environment",
        fieldLabel: "Environment",
        fieldType: "text",
        isRequired: false,
        isEncrypted: false,
        sortOrder: 3,
      },
    ],
  },
  namespace: {
    name: "namespace",
    displayName: "Namespace",
    category: "sandbox",
    configSchema: z.object({
      apiToken: z.string().min(1, "API token is required"),
      region: z.enum(["us", "eu"]).optional(),
    }),
    fields: [
      {
        fieldName: "apiToken",
        fieldLabel: "API Token",
        fieldType: "password",
        isRequired: true,
        isEncrypted: true,
        sortOrder: 1,
      },
      {
        fieldName: "region",
        fieldLabel: "Region (us or eu)",
        fieldType: "text",
        isRequired: false,
        isEncrypted: false,
        sortOrder: 2,
      },
    ],
  },
  // Sandboxes only. Without a provider order, ComputeSDK follows the organization's saved
  // routing (ComputeSDK credits included). An order bypasses that and uses the organization's
  // connected provider keys (BYOK).
  computesdk: {
    name: "computesdk",
    displayName: "ComputeSDK",
    category: "sandbox",
    configSchema: z.object({
      apiKey: z.string().min(1, "API key is required"),
      providerOrder: z
        .string()
        .regex(
          /^\s*(?:[a-z0-9-]+\s*(?:,\s*[a-z0-9-]+\s*)*)?$/,
          "List provider ids separated by commas, such as e2b, daytona",
        )
        .optional(),
      image: z.string().optional(),
    }),
    fields: [
      {
        fieldName: "apiKey",
        fieldLabel: "API Key",
        fieldType: "password",
        isRequired: true,
        isEncrypted: true,
        sortOrder: 1,
      },
      {
        fieldName: "providerOrder",
        fieldLabel: "Provider order (optional, BYOK only; e.g. e2b, daytona)",
        fieldType: "text",
        isRequired: false,
        isEncrypted: false,
        sortOrder: 2,
      },
      {
        fieldName: "image",
        fieldLabel: "Image (optional, provider-specific)",
        fieldType: "text",
        isRequired: false,
        isEncrypted: false,
        sortOrder: 3,
      },
    ],
  },
  boxd: {
    name: "boxd",
    displayName: "boxd",
    category: "sandbox",
    configSchema: z.object({
      apiKey: z.string().min(1, "API key is required"),
      region: z.string().optional(),
      org: z.string().optional(),
      baseURL: z.url("Must be a valid URL").optional(),
    }),
    fields: [
      {
        fieldName: "apiKey",
        fieldLabel: "API Key",
        fieldType: "password",
        isRequired: true,
        isEncrypted: true,
        sortOrder: 1,
      },
      {
        fieldName: "region",
        fieldLabel: "Region (e.g. fra or nyc)",
        fieldType: "text",
        isRequired: false,
        isEncrypted: false,
        sortOrder: 2,
      },
      {
        fieldName: "org",
        fieldLabel: "Organization",
        fieldType: "text",
        isRequired: false,
        isEncrypted: false,
        sortOrder: 3,
      },
      {
        fieldName: "baseURL",
        fieldLabel: "Base URL (self-hosted)",
        fieldType: "url",
        isRequired: false,
        isEncrypted: false,
        sortOrder: 4,
      },
    ],
  },
  instabox: {
    name: "instabox",
    displayName: "InstaBox",
    category: "sandbox",
    configSchema: requireApiKeyOrOAuthClient(
      z.object({
        apiKey: z.string().optional(),
        orgId: z.string().optional(),
        baseURL: z.url("Must be a valid URL").optional(),
        acceptMinimumLease: z.boolean().optional(),
        webhookSecret: z.string().optional(),
        ...oauthClientSchema,
      }),
    ),
    fields: [
      {
        fieldName: "apiKey",
        fieldLabel: "API Key (optional with OAuth)",
        fieldType: "password",
        isRequired: false,
        isEncrypted: true,
        sortOrder: 1,
      },
      {
        fieldName: "orgId",
        fieldLabel: "Organization ID (optional)",
        fieldType: "text",
        isRequired: false,
        isEncrypted: false,
        sortOrder: 2,
      },
      {
        fieldName: "baseURL",
        fieldLabel: "Base URL (optional)",
        fieldType: "url",
        isRequired: false,
        isEncrypted: false,
        sortOrder: 3,
      },
      {
        fieldName: "acceptMinimumLease",
        fieldLabel: "Allow macOS boxes (accepts 24-hour minimum Mac lease)",
        fieldType: "boolean",
        isRequired: false,
        isEncrypted: false,
        sortOrder: 4,
      },
      {
        fieldName: "webhookSecret",
        fieldLabel: "Webhook Signing Secret (optional)",
        fieldType: "password",
        isRequired: false,
        isEncrypted: true,
        sortOrder: 5,
      },
      ...oauthClientFields(6),
    ],
  },
};

export function getProviderDefinition(providerName: string): ProviderDefinition | undefined {
  return PROVIDER_DEFINITIONS[providerName];
}

export function getAllProviderDefinitions(): ProviderDefinition[] {
  return Object.values(PROVIDER_DEFINITIONS);
}

export function validateProviderConfig(
  providerName: string,
  config: Record<string, any>,
): { success: boolean; data?: any; errors?: string[] } {
  const definition = getProviderDefinition(providerName);
  if (!definition) {
    return { success: false, errors: [`Unknown provider: ${providerName}`] };
  }

  const result = definition.configSchema.safeParse(config);
  if (!result.success) {
    const errors = result.error.issues.map((issue) => {
      const path = issue.path.join(".");
      return `${path}: ${issue.message}`;
    });
    return { success: false, errors };
  }

  return { success: true, data: result.data };
}
