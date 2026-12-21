"use client";

import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import Image from "next/image";
import { Check, Copy, Loader2, Pencil, Plus, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { EXECUTOR_MCP_URL, type McpAuthentication } from "@gitterm/schema/mcp";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { Seg } from "@/components/site/seg";
import { StatusDot } from "@/components/dashboard/kit";
import { DefaultConnectionSwitch } from "./default-connection-switch";
import { queryClient, trpc } from "@/utils/trpc";
import { track } from "@/lib/analytics";
import { rememberReturnTo } from "@/lib/return-to";

type AuthMode = "oauth" | "none" | "bearer" | "headers";
type Form = {
  id?: string;
  integration: "mcp" | "executor";
  name: string;
  url: string;
  authMode: AuthMode;
  token: string;
  headers: string;
  codemode: boolean;
  originalUrl?: string;
  originalAuthType?: string;
};
const emptyForm = (integration: "mcp" | "executor"): Form => ({
  integration,
  name: integration === "executor" ? "Executor" : "",
  url: integration === "executor" ? EXECUTOR_MCP_URL : "",
  authMode: integration === "executor" ? "oauth" : "none",
  token: "",
  headers: "",
  codemode: true,
});
const statusLabels: Record<string, string> = {
  connected: "Test passed",
  untested: "Not tested",
  needs_auth: "Needs sign-in",
  error: "Connection failed",
  suspended: "Suspended",
};

async function refreshMcpConnections() {
  await queryClient.invalidateQueries({ queryKey: trpc.integrations.connections.list.queryKey() });
}

function CopyConnectionId({ id, name }: { id: string; name: string }) {
  const [copied, setCopied] = useState(false);
  const copiedTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copiedTimeout.current) clearTimeout(copiedTimeout.current);
    },
    [],
  );

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(id);
      setCopied(true);
      if (copiedTimeout.current) clearTimeout(copiedTimeout.current);
      copiedTimeout.current = setTimeout(() => setCopied(false), 1800);
      toast.success("Integration ID copied");
    } catch {
      toast.error("Couldn't copy the integration ID");
    }
  }

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      onClick={handleCopy}
      aria-label={copied ? "Integration ID copied" : `Copy integration ID for ${name}`}
      title={`Connection ID: ${id}`}
      className="text-fg-3 hover:bg-fill-2 hover:text-fg"
    >
      {copied ? <Check className="size-4 text-primary" /> : <Copy className="size-4" />}
      <span className="sr-only" aria-live="polite">
        {copied ? "Copied" : ""}
      </span>
    </Button>
  );
}

function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: React.ReactNode;
  hint?: React.ReactNode;
}) {
  return (
    <label className="block space-y-1.5">
      <span className="block text-[13px] font-medium text-fg-2">{label}</span>
      {children}
      {hint ? <span className="block text-[12.5px] leading-relaxed text-fg-4">{hint}</span> : null}
    </label>
  );
}

function authentication(current: Form): McpAuthentication | undefined {
  const keep =
    current.id &&
    current.url === current.originalUrl &&
    current.authMode === current.originalAuthType;
  if (keep && (current.authMode === "oauth" || (!current.token && !current.headers)))
    return undefined;
  if (current.authMode === "none" || current.authMode === "oauth")
    return { type: current.authMode };
  if (current.authMode === "bearer") {
    if (!current.token.trim()) throw new Error("Enter a bearer token");
    return { type: "headers", headers: { Authorization: `Bearer ${current.token.trim()}` } };
  }
  let headers: unknown;
  try {
    headers = JSON.parse(current.headers);
  } catch {
    throw new Error("Enter custom headers as a JSON object");
  }
  if (
    !headers ||
    typeof headers !== "object" ||
    Array.isArray(headers) ||
    !Object.values(headers).every((value) => typeof value === "string")
  )
    throw new Error("Header values must be strings");
  return { type: "headers", headers: headers as Record<string, string> };
}

const AUTH_OPTIONS: { value: AuthMode; label: string }[] = [
  { value: "oauth", label: "Sign in" },
  { value: "none", label: "None" },
  { value: "bearer", label: "Bearer token" },
  { value: "headers", label: "Headers" },
];

/** Off to the provider's sign-in page; its callback lands on Integrations. */
function startSignIn(authorizeUrl: string) {
  rememberReturnTo(null);
  window.location.assign(authorizeUrl);
}

export function McpConnections({
  allowCustom,
  allowExecutor,
  embedded = false,
}: {
  allowCustom: boolean;
  allowExecutor: boolean;
  /** Drops the title row when the integrations list already shows it. */
  embedded?: boolean;
}) {
  const [form, setForm] = useState<Form | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const {
    data: all = [],
    isLoading,
    error,
  } = useQuery(trpc.integrations.connections.list.queryOptions());
  // Each list shows only the kinds it can add, so Executor and MCP servers can sit apart.
  const connections = all.filter(
    (connection) =>
      (connection.integration === "mcp" && allowCustom) ||
      (connection.integration === "executor" && allowExecutor),
  );
  const create = useMutation(trpc.integrations.connections.create.mutationOptions());
  const update = useMutation(trpc.integrations.mcp.update.mutationOptions());
  const test = useMutation(trpc.integrations.mcp.test.mutationOptions());
  const remove = useMutation(trpc.integrations.connections.remove.mutationOptions());
  const authorize = useMutation(trpc.integrations.mcp.authorize.mutationOptions());
  const saving = create.isPending || update.isPending || authorize.isPending;
  // The provider's sign-in page returns to the API, which redirects back here.
  const signIn = async (id: string) =>
    startSignIn((await authorize.mutateAsync({ id })).authorizeUrl);
  const change = <K extends keyof Form>(key: K, value: Form[K]) =>
    setForm((current) => (current ? { ...current, [key]: value } : current));

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!form) return;
    try {
      const auth = authentication(form);
      if (form.id) {
        await update.mutateAsync({
          id: form.id,
          name: form.name,
          url: form.url,
          codemode: form.codemode,
          authentication: auth,
        });
        if (auth?.type === "oauth") return await signIn(form.id);
        toast.success(
          "Connection updated for new workspaces. Test it again if the endpoint or credentials changed.",
        );
      } else {
        const result = await create.mutateAsync({
          integration: form.integration,
          name: form.name,
          url: form.url,
          codemode: form.codemode,
          authentication: auth!,
        });
        // Added means persisted, not necessarily authenticated or passing its connection test.
        track("integration_added", { integration_type: form.integration });
        if (result.status === "pending") return startSignIn(result.authorizeUrl);
        toast[result.status === "connected" ? "success" : "warning"](
          result.status === "connected"
            ? "MCP connection test passed"
            : "Connection saved. It needs attention before you can attach it.",
          { description: result.status === "saved" ? result.message : undefined },
        );
      }
      setForm(null);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Couldn't save MCP connection");
    } finally {
      await refreshMcpConnections();
    }
  }

  async function action(id: string, kind: "test" | "remove") {
    if (
      kind === "remove" &&
      !window.confirm(
        "Remove this saved connection? Workspaces that use its sign-in lose access within an hour. Workspaces given a token or headers keep them; revoke those at the MCP provider or Executor.",
      )
    )
      return;
    setBusyId(id);
    try {
      if (kind === "test") {
        const result = await test.mutateAsync({ id });
        toast[result.status === "connected" ? "success" : "error"](result.message);
      } else {
        await remove.mutateAsync({ id });
        if (form?.id === id) setForm(null);
        toast.success("Saved connection removed");
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "MCP operation failed");
    } finally {
      setBusyId(null);
      await refreshMcpConnections();
    }
  }

  const connectionForm = form ? (
    <form onSubmit={submit} className="space-y-5">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-[15px] font-semibold text-fg">
          {form.id
            ? "Edit connection"
            : form.integration === "executor"
              ? "Connect Executor"
              : "New MCP connection"}
        </h3>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="-my-2 -mr-2 text-fg-3"
          aria-label="Cancel connection form"
          disabled={saving}
          onClick={() => setForm(null)}
        >
          <X className="size-4" />
        </Button>
      </div>
      {form.integration === "executor" ? (
        <p className="text-[13px] leading-relaxed text-fg-3">
          Configure your apps in{" "}
          <a
            href="https://executor.sh"
            target="_blank"
            rel="noreferrer"
            className="text-fg-2 underline decoration-line-2 underline-offset-2 hover:text-fg"
          >
            Executor
          </a>
          , then sign in. You choose the organization, which apps your agents can reach, and how
          tool calls are approved on Executor&apos;s sign-in page. For self-hosted Executor, use
          your own public HTTPS origin. To use a personal access token instead, choose Bearer token.
        </p>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Connection name">
          <Input
            autoFocus
            required
            maxLength={100}
            value={form.name}
            onChange={(event) => change("name", event.target.value)}
            placeholder="e.g. Documentation · personal"
          />
        </Field>
        <Field
          label="MCP endpoint"
          hint="Public HTTPS Streamable HTTP endpoint. Connection tests block private-network addresses."
        >
          <Input
            required
            type="url"
            value={form.url}
            onChange={(event) => change("url", event.target.value)}
            placeholder={
              form.integration === "executor" ? EXECUTOR_MCP_URL : "https://mcp.example.com/mcp"
            }
            spellCheck={false}
          />
        </Field>
      </div>
      {/* A div, not Field's <label>: a label would forward clicks to the first switch option. */}
      <div className="space-y-1.5">
        <span className="block text-[13px] font-medium text-fg-2">Authentication</span>
        <Seg
          ariaLabel="Authentication"
          options={AUTH_OPTIONS}
          value={form.authMode}
          onChange={(value) => change("authMode", value)}
          fill
          className="sm:w-auto"
        />
        <span className="block text-[12.5px] leading-relaxed text-fg-4">
          {form.authMode === "oauth"
            ? "Sign in through the server's own page. Gitterm keeps the refresh token; workspaces get short-lived access tokens."
            : form.id
              ? "Leave credential fields blank to keep the current authentication while the endpoint is unchanged."
              : "Bearer tokens (API keys) and custom headers are encrypted at rest."}
        </span>
      </div>
      {form.authMode === "bearer" ? (
        <Field label="Bearer token or API key">
          <Input
            type="password"
            autoComplete="new-password"
            value={form.token}
            onChange={(event) => change("token", event.target.value)}
            placeholder={form.id ? "Leave blank to keep existing credential" : "Paste your token"}
          />
        </Field>
      ) : null}
      {form.authMode === "headers" ? (
        <Field
          label="Header JSON"
          hint="Values are encrypted; cookies and transport/proxy headers are not allowed."
        >
          <Textarea
            rows={3}
            autoComplete="off"
            spellCheck={false}
            value={form.headers}
            onChange={(event) => change("headers", event.target.value)}
            placeholder={
              form.id ? "Leave blank to keep existing headers" : '{"X-API-Key": "your-key"}'
            }
            className="font-mono text-[13px]"
          />
        </Field>
      ) : null}
      <label className="flex items-center gap-2.5 text-[13.5px] text-fg-2">
        <Checkbox
          checked={form.codemode}
          onCheckedChange={(checked) => change("codemode", checked === true)}
        />
        Use OpenCode Code Mode (recommended)
      </label>
      {form.id ? (
        <p className="text-[13px] leading-relaxed text-fg-3">
          Changes apply to newly created workspaces. Existing workspaces keep their configuration
          and credentials; revoke tokens at the provider to stop their access.
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="secondary" disabled={saving} onClick={() => setForm(null)}>
          Cancel
        </Button>
        <Button type="submit" disabled={saving} className="gap-2">
          {saving ? <Loader2 className="size-4 animate-spin" /> : null}
          {form.authMode === "oauth" &&
          (!form.id || form.originalAuthType !== "oauth" || form.url !== form.originalUrl)
            ? "Save and sign in"
            : form.id
              ? "Save changes"
              : "Save and test"}
        </Button>
      </div>
    </form>
  ) : null;
  // Editing replaces the connection's own card so there is one source of truth on screen.
  const editingId = form?.id ?? null;
  const addButtons = (
    <div className="flex shrink-0 flex-wrap gap-2">
      {allowExecutor ? (
        <Button
          type="button"
          size="sm"
          onClick={() => setForm(emptyForm("executor"))}
          disabled={saving || busyId !== null}
          className="h-9"
        >
          <Plus className="size-4" />
          Connect Executor
        </Button>
      ) : null}
      {allowCustom ? (
        <Button
          type="button"
          size="sm"
          onClick={() => setForm(emptyForm("mcp"))}
          disabled={saving || busyId !== null}
          className="h-9"
        >
          <Plus className="size-4" />
          Add MCP server
        </Button>
      ) : null}
    </div>
  );
  // Embedded with nothing yet: the buttons sit inside the empty state instead of their own row.
  const addInEmptyState = embedded && !form && !isLoading && !error && connections.length === 0;

  return (
    <section className="space-y-5">
      {embedded ? null : (
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold tracking-tight text-fg">Tools for your agent</h2>
            <p className="mt-1 max-w-lg text-sm leading-relaxed text-fg-3">
              Connect a remote MCP server, or bring your tool catalog through Executor. OpenCode
              connects directly, so Gitterm never sees the tool traffic.
            </p>
          </div>
          {addButtons}
        </header>
      )}

      {form && !editingId ? connectionForm : null}

      {error ? (
        <p role="alert" className="text-[13.5px] text-destructive">
          Couldn&apos;t load MCP connections: {error.message}
        </p>
      ) : null}
      {isLoading ? <p className="text-[13px] text-fg-4">Loading connections…</p> : null}
      {!isLoading && !error && !connections.length ? (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-[13.5px] leading-relaxed text-fg-3">
            {allowCustom ? (
              <>
                <span className="font-medium text-fg-2">No MCP servers yet.</span> Add a
                documentation server, or any public HTTPS MCP endpoint.
              </>
            ) : (
              <>
                <span className="font-medium text-fg-2">No Executor catalog yet.</span> Connect your
                Executor organization once and every tool in it reaches your agents.
              </>
            )}
          </p>
          {addInEmptyState ? addButtons : null}
        </div>
      ) : null}
      {connections.length ? (
        <div className="max-h-[36rem] divide-y divide-line overflow-y-auto overscroll-contain">
          {connections.map((connection) => {
            const details = connection.details;
            if (details.integration !== "mcp" && details.integration !== "executor") return null;
            if (connection.id === editingId) {
              return (
                <div key={connection.id} className="py-4 first:pt-0 last:pb-0">
                  {connectionForm}
                </div>
              );
            }
            return (
              <article key={connection.id} className="py-4 first:pt-0 last:pb-0">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="flex min-w-0 items-start gap-3">
                    <Image
                      src={connection.integration === "executor" ? "/executor.png" : "/mcp.svg"}
                      width={24}
                      height={24}
                      alt=""
                      className="mt-0.5 shrink-0"
                    />
                    <div className="min-w-0">
                      <h3 className="break-words text-[14px] font-medium text-fg">
                        {connection.name}
                      </h3>
                      <p className="mt-1 break-all font-mono text-[12.5px] text-fg-4">
                        {details.url}
                      </p>
                      <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-fg-3">
                        <StatusDot
                          tone={
                            connection.status === "connected"
                              ? "ok"
                              : connection.status === "untested"
                                ? "muted"
                                : "warn"
                          }
                        >
                          {statusLabels[connection.status]}
                        </StatusDot>
                        <span>
                          {details.toolCount !== null ? `${details.toolCount} tools · ` : ""}
                          {details.authType === "oauth"
                            ? "Sign-in"
                            : details.authType === "none"
                              ? "No auth"
                              : details.authType === "bearer"
                                ? "Bearer token"
                                : "Encrypted headers"}
                        </span>
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <div className="mr-2">
                      <DefaultConnectionSwitch id={connection.id} name={connection.name} />
                    </div>
                    {busyId === connection.id ? (
                      <Loader2 className="mr-2 size-4 animate-spin text-fg-3" />
                    ) : null}
                    {details.authType === "oauth" && connection.status === "needs_auth" ? (
                      <Button
                        type="button"
                        size="sm"
                        disabled={busyId !== null || saving}
                        onClick={() =>
                          signIn(connection.id).catch((cause) =>
                            toast.error(
                              cause instanceof Error ? cause.message : "Couldn't start sign-in",
                            ),
                          )
                        }
                      >
                        Sign in
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        disabled={busyId !== null || saving}
                        onClick={() => action(connection.id, "test")}
                      >
                        Test
                      </Button>
                    )}
                    <CopyConnectionId id={connection.id} name={connection.name} />
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      disabled={saving || busyId !== null}
                      aria-label={`Edit ${connection.name}`}
                      className="text-fg-3 hover:bg-fill-2 hover:text-fg"
                      onClick={() =>
                        setForm({
                          ...emptyForm(connection.integration as "mcp" | "executor"),
                          id: connection.id,
                          name: connection.name,
                          url: details.url,
                          originalUrl: details.url,
                          originalAuthType: details.authType,
                          authMode: details.authType,
                          codemode: details.codemode,
                        })
                      }
                    >
                      <Pencil className="size-4" />
                    </Button>
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      disabled={busyId !== null || saving}
                      aria-label={`Remove ${connection.name}`}
                      className="text-fg-3 hover:bg-destructive/10 hover:text-destructive"
                      onClick={() => action(connection.id, "remove")}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      ) : null}
      {/* Embedded: adding sits under the list, so the connections lead. */}
      {embedded && !addInEmptyState && !form && !isLoading && !error ? (
        <div className="flex justify-end border-t border-line pt-4">{addButtons}</div>
      ) : null}
    </section>
  );
}
