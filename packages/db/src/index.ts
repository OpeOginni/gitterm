import { existsSync } from "node:fs";
import dotenv from "dotenv";

// Prefer an already-set DATABASE_URL (Docker/prod). Only load local dev env as fallback.
if (!process.env.DATABASE_URL) {
  const devEnvPath = "../../apps/server/.env.development.local";
  if (existsSync(devEnvPath)) {
    dotenv.config({ path: devEnvPath });
  }
}

import { drizzle } from "drizzle-orm/node-postgres";

import * as authSchema from "./schema/auth";
import * as cloudSchema from "./schema/cloud";
import * as workspaceSchema from "./schema/workspace";
import * as integrationsSchema from "./schema/integrations";
import * as modelCredentialsSchema from "./schema/model-credentials";
import * as providerConfigSchema from "./schema/provider-config";
import * as workspaceRouteAccessSchema from "./schema/workspace-route-access";
import * as workspaceSetupSchema from "./schema/workspace-setup";
import * as agentRunSchema from "./schema/agent-run";
import * as credentialSecuritySchema from "./schema/credential-security";
import * as mcpSchema from "./schema/mcp";
import * as botSchema from "./schema/bot";
import * as billingSchema from "./schema/billing";
import * as billingAnalyticsSchema from "./schema/billing-analytics";
import * as sandboxConnectionSchema from "./schema/sandbox-connection";

export const db = drizzle(process.env.DATABASE_URL || "", {
  schema: {
    ...authSchema,
    ...cloudSchema,
    ...workspaceSchema,
    ...integrationsSchema,
    ...modelCredentialsSchema,
    ...providerConfigSchema,
    ...workspaceRouteAccessSchema,
    ...workspaceSetupSchema,
    ...agentRunSchema,
    ...credentialSecuritySchema,
    ...mcpSchema,
    ...botSchema,
    ...billingSchema,
    ...billingAnalyticsSchema,
    ...sandboxConnectionSchema,
  },
});

export {
  eq,
  and,
  or,
  asc,
  desc,
  sql,
  like,
  not,
  lt,
  lte,
  gt,
  gte,
  isNull,
  isNotNull,
  inArray,
  ne,
  SQL,
} from "drizzle-orm";
