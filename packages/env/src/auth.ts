/**
 * Auth Environment Configuration
 *
 * Usage:
 *   import env from '@gitterm/env/auth';
 */

import {
  z,
  parseEnv,
  deploymentMode,
  polarEnvironment,
  optional,
  boolWithDefault,
  nodeEnv,
} from "./index";

const schema = z.object({
  NODE_ENV: nodeEnv,

  DEPLOYMENT_MODE: deploymentMode,
  BASE_DOMAIN: z.string().default("gitterm.dev"),

  // Auth
  BETTER_AUTH_SECRET: optional, // Will fail at runtime if not set
  AUTH_ENCRYPT_OAUTH_TOKENS: boolWithDefault(false),
  BETTER_AUTH_URL: optional,
  CORS_ORIGIN: optional,

  // GitHub
  GITHUB_APP_CLIENT_ID: optional,
  GITHUB_APP_CLIENT_SECRET: optional,

  // Polar
  POLAR_ACCESS_TOKEN: optional,
  POLAR_WEBHOOK_SECRET: optional,
  POLAR_ENVIRONMENT: polarEnvironment,
  POLAR_STARTER_PRODUCT_ID: optional,
  POLAR_PRO_PRODUCT_ID: optional,
  POLAR_GROWTH_PRODUCT_ID: optional,
  /** One-time credits product; the amount paid (before tax) is credited. */
  POLAR_CREDITS_PRODUCT_ID: optional,
  /** Deprecated alias for POLAR_CREDITS_PRODUCT_ID kept for zero-downtime migration. */
  POLAR_CREDITS_25_PRODUCT_ID: optional,

  ENABLE_BILLING: boolWithDefault(false),
});

export type AuthEnv = z.infer<typeof schema>;

const env = parseEnv(schema);
export default env;

export const isManaged = () => env.DEPLOYMENT_MODE === "managed";
export const isProduction = () => env.NODE_ENV === "production";
export const isBillingEnabled = () =>
  (env.ENABLE_BILLING || isManaged()) && !!env.POLAR_ACCESS_TOKEN;
export const getGitHubAuthCredentials = () => {
  const clientId = env.GITHUB_APP_CLIENT_ID;
  const clientSecret = env.GITHUB_APP_CLIENT_SECRET;

  return clientId && clientSecret ? { clientId, clientSecret } : null;
};

export const isGitHubAuthEnabled = () => isManaged() && !!getGitHubAuthCredentials();

export { schema as authEnvSchema };
