import { boolean, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { user } from "./auth";

export type SandboxConnectionStatus = "pending" | "connected" | "needs_reauth";

/**
 * A user's own compute account at a sandbox provider (Boat, InstaBox), connected with OAuth.
 * Sandboxes created through it run and bill there instead of on the deployment's account.
 */
export const sandboxProviderConnection = pgTable(
  "sandbox_provider_connection",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** `boat` or `instabox`. */
    providerKey: text("provider_key").notNull(),
    /** Boat organization or InstaBox workspace the grant reaches. */
    accountId: text("account_id"),
    accountLabel: text("account_label"),
    /** Encrypted JSON: tokens, expiry, granted scope, Boat org, and a sign-in in progress. */
    encryptedAuth: text("encrypted_auth"),
    status: text("status").$type<SandboxConnectionStatus>().notNull().default("pending"),
    /** Off: workspaces on this account aren't paused for being idle. */
    pauseWhenIdle: boolean("pause_when_idle").notNull().default(true),
    connectedAt: timestamp("connected_at"),
    lastRefreshedAt: timestamp("last_refreshed_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("sandbox_provider_connection_user_provider_idx").on(
      table.userId,
      table.providerKey,
    ),
  ],
);

export type SandboxProviderConnection = typeof sandboxProviderConnection.$inferSelect;
