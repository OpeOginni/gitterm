"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { DashboardHeader, DashboardShell } from "@/components/dashboard/shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Seg } from "@/components/site/seg";
import { Textarea } from "@/components/ui/textarea";
import { ChevronLeft, Loader2, Lock, MapPin, Plus, ScrollText, Trash2 } from "lucide-react";
import { trpcClient } from "@/utils/trpc";
import { getIcon } from "@/components/dashboard/create-instance/types";
import type { Route } from "next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import Link from "next/link";
import Image from "next/image";
import { cn } from "@/lib/utils";
import { awsAccessProfileSchema, isOAuthSandboxProvider } from "@gitterm/schema";
import { ProviderWebhookGuide } from "../_components/provider-webhook-guide";
import { ProviderOAuthGuide } from "../_components/provider-oauth-guide";
import { formatMachineSize } from "@/components/dashboard/create-instance/types";
import { AwsAccessProfiles } from "../_components/aws-access-profiles";
import { Panel, PanelRow, SectionHeading, StatusDot } from "@/components/dashboard/kit";
import { formPanel, providerStatus, useAdminGuard } from "../../_components/admin";

interface ProviderConfigField {
  fieldName: string;
  fieldLabel: string;
  fieldType: "text" | "password" | "number" | "select" | "url" | "boolean";
  isRequired: boolean;
  isEncrypted: boolean;
  defaultValue?: string;
  options?: Array<{ value: string; label: string }>;
  sortOrder: number;
}

type MachineField = {
  path: string;
  label: string;
  type?: "number" | "text" | "select";
  placeholder?: string;
  options?: string[];
};

const MACHINE_FIELDS: Record<string, MachineField[]> = {
  aws: [
    { path: "instanceType", label: "EC2 instance type", placeholder: "m7i.xlarge" },
    { path: "diskGb", label: "Disk (GiB)", type: "number", placeholder: "40" },
  ],
  e2b: [
    { path: "templateId", label: "Template ID", placeholder: "gitterm-opencode" },
    { path: "sshTemplateId", label: "SSH template ID", placeholder: "Optional" },
    { path: "templateSuffix", label: "Template size suffix", placeholder: "-lg" },
  ],
  daytona: [
    { path: "resources.cpu", label: "CPU", type: "number", placeholder: "2" },
    { path: "resources.memory", label: "Memory (GB)", type: "number", placeholder: "4" },
    { path: "resources.disk", label: "Disk (GB)", type: "number", placeholder: "20" },
  ],
  vercel: [{ path: "vcpus", label: "vCPUs", type: "number", placeholder: "2" }],
  boat: [
    {
      path: "size",
      label: "Box size",
      type: "select",
      options: ["small", "default", "large", "xlarge"],
    },
  ],
  gcp: [
    { path: "machineType", label: "Compute Engine machine type", placeholder: "e2-standard-2" },
    { path: "diskGb", label: "Boot disk (GiB)", type: "number", placeholder: "20" },
  ],
  exedev: [
    { path: "cpu", label: "CPUs", type: "number", placeholder: "2" },
    { path: "memory", label: "Memory", placeholder: "8GB" },
    { path: "disk", label: "Disk", placeholder: "25GB" },
  ],
  blaxel: [{ path: "memory", label: "Memory (MB)", type: "number", placeholder: "4096" }],
  modal: [
    { path: "cpu", label: "Physical cores (1 = 2 vCPU)", type: "number", placeholder: "2" },
    { path: "memoryMiB", label: "Memory (MiB)", type: "number", placeholder: "4096" },
    { path: "gpu", label: "GPU", placeholder: "L4" },
  ],
  namespace: [
    { path: "vcpus", label: "vCPUs", type: "number", placeholder: "2" },
    { path: "memoryMb", label: "Memory (MB)", type: "number", placeholder: "4096" },
    { path: "arch", label: "Architecture", type: "select", options: ["amd64", "arm64"] },
  ],
  // A router size, or raw resources instead.
  computesdk: [
    {
      path: "size",
      label: "Size",
      type: "select",
      options: ["small", "medium", "large", "xlarge", "2xlarge", "3xlarge"],
    },
    { path: "cpus", label: "CPUs", type: "number", placeholder: "Instead of a size" },
    { path: "memoryMb", label: "Memory (MB)", type: "number", placeholder: "Instead of a size" },
    { path: "diskMb", label: "Disk (MB)", type: "number", placeholder: "Instead of a size" },
  ],
  boxd: [
    { path: "vcpu", label: "vCPUs (1, 2, 4, or 8)", type: "number", placeholder: "2" },
    { path: "memory", label: "Memory", placeholder: "8G" },
  ],
  instabox: [
    { path: "vcpus", label: "vCPUs", type: "number", placeholder: "4" },
    { path: "memMiB", label: "Memory (MiB)", type: "number", placeholder: "8192" },
    { path: "gpu", label: "GPU (e.g. l4)", placeholder: "l4" },
    { path: "template", label: "Template (e.g. macos)", placeholder: "default" },
  ],
};

function setNestedOption(options: Record<string, any>, path: string, value: string) {
  const [parent, child] = path.split(".");
  const parsedValue =
    value === "" ? undefined : Number.isFinite(Number(value)) ? Number(value) : value;
  if (!child) return { ...options, [parent]: parsedValue };
  return { ...options, [parent]: { ...options[parent], [child]: parsedValue } };
}

/** What a provider on the deployment's own cloud needs before its settings work. */
const CLOUD_GUIDES: Record<string, { title: string; text: string; href: string }> = {
  aws: {
    title: "Connect a private AWS subnet",
    text: "GitTerm starts one EC2 instance per sandbox and must reach it on TCP 39087. Leave the access keys empty to use the GitTerm server's own IAM role.",
    href: "https://gitterm.dev/docs/self-hosting/aws",
  },
  gcp: {
    title: "Connect a private Google Cloud subnet",
    text: "Set up Application Default Credentials for the GitTerm server and worker, and allow the GitTerm server, worker and proxy to reach the sandbox subnet on TCP 39087. No service account key is needed in this form.",
    href: "https://gitterm.dev/docs/self-hosting/google-cloud",
  },
};

/** Boat and InstaBox run on the deployment's API key or on users' own accounts, never both. */
type AccessMode = "apiKey" | "oauth";
const OAUTH_FIELDS = ["oauthClientId", "oauthClientSecret"];
/** Used by both modes. */
const SHARED_ACCESS_FIELDS = ["baseURL"];
const fieldAccessMode = (fieldName: string): AccessMode | null =>
  OAUTH_FIELDS.includes(fieldName)
    ? "oauth"
    : SHARED_ACCESS_FIELDS.includes(fieldName)
      ? null
      : "apiKey";
const savedAccessMode = (config: Record<string, unknown> | undefined): AccessMode =>
  String(config?.oauthClientId ?? "").trim() ? "oauth" : "apiKey";

const MACHINE_SELECTION_MODES = [
  { value: "standard", label: "Default size only" },
  { value: "profiles", label: "Users pick a size" },
] as const;

function getMachineProfileKey(name: string) {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export default function ProviderSettingsPage() {
  const params = useParams();
  const providerId = useMemo(() => {
    const param = params?.providerId;
    return Array.isArray(param) ? param[0] : param;
  }, [params]);

  const { ready } = useAdminGuard();
  const queryClient = useQueryClient();

  const [providerName, setProviderName] = useState("");
  const [allowUserRegionSelection, setAllowUserRegionSelection] = useState(true);
  const [selectedProviderTypeId, setSelectedProviderTypeId] = useState("");
  const [configForm, setConfigForm] = useState<Record<string, any>>({});
  const [accessMode, setAccessMode] = useState<AccessMode>("apiKey");
  // Unsaved credential edits must survive region toggles. Those mutations refetch
  // the provider, but they do not change the saved config.
  const settingsDirtyRef = useRef(false);
  const hydratedProviderIdRef = useRef<string | null>(null);
  const appliedSettingsKeyRef = useRef("");
  const markSettingsDirty = () => {
    settingsDirtyRef.current = true;
  };
  const [newRegion, setNewRegion] = useState({
    name: "",
    location: "",
    externalRegionIdentifier: "",
  });
  const emptyMachineProfile = {
    name: "",
    vcpus: "",
    memoryGb: "",
    providerOptions: {} as Record<string, any>,
    isDefault: false,
  };
  const [newMachineProfile, setNewMachineProfile] = useState(emptyMachineProfile);
  const [setupAgentTypeId, setSetupAgentTypeId] = useState("all");
  const [setupScript, setSetupScript] = useState("");

  const refreshProviderQueries = () => {
    queryClient.invalidateQueries({ queryKey: ["admin", "providers"] });
    queryClient.invalidateQueries({
      queryKey: ["admin", "provider", providerId],
    });
  };

  const { data: provider, isLoading: isLoadingProvider } = useQuery({
    queryKey: ["admin", "provider", providerId],
    queryFn: () =>
      trpcClient.admin.infrastructure.getProvider.query({
        id: providerId as string,
      }),
    enabled: !!providerId,
  });

  const { data: providerTypes } = useQuery({
    queryKey: ["admin", "providerTypes"],
    queryFn: () => trpcClient.admin.infrastructure.listProviderTypes.query(),
  });

  const { data: agentTypes } = useQuery({
    queryKey: ["admin", "agentTypes"],
    queryFn: () => trpcClient.admin.infrastructure.listAgentTypes.query(),
  });

  const { data: setupDefaults } = useQuery({
    queryKey: ["admin", "workspaceSetupDefaults", providerId],
    queryFn: () =>
      trpcClient.admin.infrastructure.listWorkspaceSetupDefaults.query({
        cloudProviderId: providerId as string,
      }),
    enabled: !!providerId,
  });

  const { data: machineProfileData } = useQuery({
    queryKey: ["admin", "machineProfiles", providerId],
    queryFn: () =>
      trpcClient.admin.infrastructure.listMachineProfiles.query({
        cloudProviderId: providerId as string,
      }),
    enabled: !!providerId,
  });
  const machineProfiles = machineProfileData?.profiles;
  // Only Gitterm's own sizes have prices; other providers' sizes start without one.
  const pricesShown =
    (machineProfileData?.billingEnabled ?? false) && provider?.providerKey === "gitterm";

  const setMachineProfilePrice = useMutation({
    mutationFn: (params: { id: string; microsPerHour: number | null }) =>
      trpcClient.admin.infrastructure.setMachineProfilePrice.mutate(params),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin", "machineProfiles", providerId] });
      toast.success("Price updated for new sessions");
    },
    onError: (error) => toast.error(error.message),
  });

  const updateProvider = useMutation({
    mutationFn: (params: {
      id: string;
      providerConfigId?: string | null;
      name?: string;
      supportsRegions?: boolean;
      allowUserRegionSelection?: boolean;
    }) => trpcClient.admin.infrastructure.updateProvider.mutate(params),
  });

  // Saved immediately, like machine profile changes; not part of the credentials form.
  const updateMachineSettings = useMutation({
    mutationFn: (params: {
      id: string;
      location?: string | null;
      machineSelectionPolicy?: { mode: (typeof MACHINE_SELECTION_MODES)[number]["value"] };
    }) => trpcClient.admin.infrastructure.updateProvider.mutate(params),
    onSuccess: () => {
      refreshProviderQueries();
      toast.success("Provider updated");
    },
    onError: (error) => toast.error(error.message),
  });

  const toggleProvider = useMutation({
    mutationFn: (params: { id: string; isEnabled: boolean }) =>
      trpcClient.admin.infrastructure.toggleProvider.mutate(params),
  });

  const createProviderConfig = useMutation({
    mutationFn: (params: {
      providerTypeId: string;
      config: Record<string, any>;
      isDefault: boolean;
    }) => trpcClient.admin.infrastructure.createProviderConfig.mutate(params),
  });

  const updateProviderConfig = useMutation({
    mutationFn: (params: { id: string; config?: Record<string, any> }) =>
      trpcClient.admin.infrastructure.updateProviderConfig.mutate(params),
  });

  const setSetupDefault = useMutation({
    mutationFn: (params: {
      cloudProviderId: string;
      agentTypeId: string | null;
      commands: string[];
    }) => trpcClient.admin.infrastructure.setWorkspaceSetupDefault.mutate(params),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["admin", "workspaceSetupDefaults", providerId],
      });
      toast.success("Default setup script saved");
    },
    onError: (error) => toast.error(error.message),
  });

  const createMachineProfile = useMutation({
    mutationFn: (params: {
      cloudProviderId: string;
      name: string;
      vcpus: number | null;
      memoryGb: number | null;
      providerOptions: Record<string, unknown>;
      isDefault: boolean;
    }) => trpcClient.admin.infrastructure.createMachineProfile.mutate(params),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin", "machineProfiles", providerId] });
      setNewMachineProfile(emptyMachineProfile);
      toast.success("Machine profile created");
    },
    onError: (error) => toast.error(error.message),
  });

  const updateMachineProfile = useMutation({
    mutationFn: (params: { id: string; isDefault?: boolean; isEnabled?: boolean }) =>
      trpcClient.admin.infrastructure.updateMachineProfile.mutate(params),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin", "machineProfiles", providerId] });
    },
    onError: (error) => toast.error(error.message),
  });

  const deleteMachineProfile = useMutation({
    mutationFn: (id: string) => trpcClient.admin.infrastructure.deleteMachineProfile.mutate({ id }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin", "machineProfiles", providerId] });
      toast.success("Machine profile deleted");
    },
    onError: (error) => toast.error(error.message),
  });

  const createRegion = useMutation({
    mutationFn: (params: {
      cloudProviderId: string;
      name: string;
      location: string;
      externalRegionIdentifier: string;
    }) => trpcClient.admin.infrastructure.createRegion.mutate(params),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin", "providers"] });
      queryClient.invalidateQueries({
        queryKey: ["admin", "provider", providerId],
      });
      setNewRegion({ name: "", location: "", externalRegionIdentifier: "" });
      toast.success("Region created");
    },
    onError: (error) => toast.error(error.message),
  });

  const toggleRegion = useMutation({
    mutationFn: ({ id, isEnabled }: { id: string; isEnabled: boolean }) =>
      trpcClient.admin.infrastructure.toggleRegion.mutate({ id, isEnabled }),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["admin", "providers"] });
      queryClient.invalidateQueries({
        queryKey: ["admin", "provider", providerId],
      });
      toast.success(`Region ${data.isEnabled ? "enabled" : "disabled"}`);
    },
    onError: (error) => toast.error(error.message),
  });

  const findProviderTypeId = (providerNameValue: string) =>
    providerTypes?.find(
      (type) => type.name.toLowerCase() === providerNameValue.trim().toLowerCase(),
    )?.id ?? "";

  // Find a provider type by key (the canonical implementation identifier on
  // the cloud_provider row). Display names are the admin's, like "AWS Frankfurt".
  const findProviderTypeIdByKey = (providerKeyValue: string | undefined | null) => {
    if (!providerKeyValue) return "";
    return (
      providerTypes?.find(
        (type) => type.name.toLowerCase() === providerKeyValue.trim().toLowerCase(),
      )?.id ?? ""
    );
  };

  const providerKey = (provider as { providerKey?: string } | undefined)?.providerKey ?? "";

  const resolvedProviderTypeId =
    selectedProviderTypeId ||
    provider?.providerConfig?.providerTypeId ||
    findProviderTypeIdByKey(providerKey) ||
    findProviderTypeId(provider?.name ?? "");

  const selectedProviderType = providerTypes?.find((type) => type.id === resolvedProviderTypeId);
  const hasAccessModes = isOAuthSandboxProvider(providerKey);
  const accessProviderName = selectedProviderType?.displayName ?? provider?.name ?? "";

  const { data: selectedProviderFields, isLoading: isLoadingFields } = useQuery({
    queryKey: ["admin", "providerConfigFields", resolvedProviderTypeId],
    queryFn: () =>
      trpcClient.admin.infrastructure.getProviderConfigFields.query({
        providerTypeId: resolvedProviderTypeId,
      }),
    enabled: !!resolvedProviderTypeId,
  });
  // Boat and InstaBox show only the chosen mode's fields, then those both modes use.
  const sharedLast = (fieldName: string) =>
    hasAccessModes && fieldAccessMode(fieldName) === null ? 1 : 0;
  const visibleFields = (selectedProviderFields ?? [])
    .filter(
      (field) => !hasAccessModes || (fieldAccessMode(field.fieldName) ?? accessMode) === accessMode,
    )
    .toSorted(
      (a, b) => sharedLast(a.fieldName) - sharedLast(b.fieldName) || a.sortOrder - b.sortOrder,
    );

  const isSavingConfig =
    createProviderConfig.isPending ||
    updateProviderConfig.isPending ||
    updateProvider.isPending ||
    toggleProvider.isPending;

  const machineFields = MACHINE_FIELDS[provider?.providerKey ?? ""] ?? [];

  useEffect(() => {
    const selectedAgentTypeId = setupAgentTypeId === "all" ? null : setupAgentTypeId;
    const selectedDefault = setupDefaults?.find(
      (entry) => entry.agentTypeId === selectedAgentTypeId,
    );
    setSetupScript(selectedDefault?.commands.join("\n") ?? "");
  }, [setupAgentTypeId, setupDefaults]);

  // Region rows are excluded. Toggling or adding one refetches the provider, but that is not a new saved configuration.
  const savedSettingsKey = JSON.stringify({
    id: provider?.id ?? null,
    updatedAt: provider?.updatedAt ?? null,
    name: provider?.name ?? null,
    allowUserRegionSelection: provider?.allowUserRegionSelection ?? null,
    providerKey: provider?.providerKey ?? null,
    configId: provider?.providerConfig?.id ?? null,
    configUpdatedAt: provider?.providerConfig?.updatedAt ?? null,
    config: provider?.providerConfig?.config ?? null,
  });

  useEffect(() => {
    if (!provider) {
      return;
    }

    if (hydratedProviderIdRef.current !== provider.id) {
      settingsDirtyRef.current = false;
      hydratedProviderIdRef.current = provider.id;
      appliedSettingsKeyRef.current = "";
    }

    if (appliedSettingsKeyRef.current === savedSettingsKey) {
      return;
    }

    if (settingsDirtyRef.current) {
      return;
    }

    appliedSettingsKeyRef.current = savedSettingsKey;
    setProviderName(provider.name ?? "");
    setAllowUserRegionSelection(provider.allowUserRegionSelection ?? true);
    setAccessMode(savedAccessMode(provider.providerConfig?.config));
    setConfigForm({ ...provider.providerConfig?.config });
  }, [provider, savedSettingsKey]);

  useEffect(() => {
    if (!provider || selectedProviderTypeId) {
      return;
    }

    // Resolution order:
    //  1. The providerConfig's explicit providerTypeId (most reliable - set at bootstrap).
    //  2. The cloud_provider's providerKey (e.g. "aws").
    //  3. Display-name match (covers legacy providers whose name equals the type
    //     name like "Railway", "E2B", etc.).
    const providerTypeId =
      provider.providerConfig?.providerTypeId ??
      findProviderTypeIdByKey((provider as any).providerKey) ??
      findProviderTypeId(provider.name);

    if (providerTypeId) {
      setSelectedProviderTypeId(providerTypeId);
    }
  }, [provider, providerTypes, selectedProviderTypeId, findProviderTypeIdByKey]);

  useEffect(() => {
    if (!selectedProviderFields) {
      return;
    }

    setConfigForm((current) => {
      const next = { ...current };
      selectedProviderFields.forEach((field) => {
        if (next[field.fieldName] === undefined && field.defaultValue !== undefined) {
          next[field.fieldName] = field.defaultValue;
        }
      });
      return next;
    });
  }, [selectedProviderFields]);

  const handleToggleProvider = async () => {
    if (!provider) {
      return;
    }
    try {
      const newEnabledState = !provider.isEnabled;
      await toggleProvider.mutateAsync({
        id: provider.id,
        isEnabled: newEnabledState,
      });
      toast.success(`Provider ${newEnabledState ? "enabled" : "disabled"}`);
      queryClient.invalidateQueries({
        queryKey: ["admin", "provider", providerId],
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to toggle provider");
      console.error("Failed to toggle provider", error);
    }
  };

  const handleSaveSettings = async () => {
    if (!provider || !resolvedProviderTypeId) {
      toast.error("Select a provider to configure.");
      return;
    }

    const nextProviderName = providerName.trim() || provider.name;
    const existingConfigId = provider.providerConfig?.id as string | undefined;
    // Drop the mode not chosen; on a saved config, null also clears its stored values.
    const config = { ...configForm };
    // Saved on their own, so an open form must not write back an older list.
    delete config.accessProfiles;
    if (hasAccessModes)
      for (const field of selectedProviderFields ?? []) {
        const mode = fieldAccessMode(field.fieldName);
        if (!mode || mode === accessMode) continue;
        if (existingConfigId) config[field.fieldName] = null;
        else delete config[field.fieldName];
      }

    try {
      if (existingConfigId) {
        await updateProviderConfig.mutateAsync({
          id: existingConfigId,
          config,
        });
      } else {
        const created = await createProviderConfig.mutateAsync({
          providerTypeId: resolvedProviderTypeId,
          config,
          isDefault: true,
        });
        await updateProvider.mutateAsync({
          id: provider.id,
          providerConfigId: created.id,
        });
      }

      if (nextProviderName !== provider.name) {
        await updateProvider.mutateAsync({
          id: provider.id,
          name: nextProviderName,
        });
      }

      if (allowUserRegionSelection !== provider.allowUserRegionSelection) {
        await updateProvider.mutateAsync({
          id: provider.id,
          allowUserRegionSelection,
        });
      }

      settingsDirtyRef.current = false;
      queryClient.invalidateQueries({ queryKey: ["admin", "providers"] });
      queryClient.invalidateQueries({
        queryKey: ["admin", "provider", providerId],
      });
      toast.success("Provider settings saved");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to save provider settings");
    }
  };

  const renderField = (field: ProviderConfigField, readOnly = false) => {
    const value = configForm[field.fieldName] ?? field.defaultValue ?? "";
    const encryptedFieldPreview = provider?.providerConfig?.configPreviews?.[field.fieldName] ?? "";
    const hasSavedEncryptedValue =
      !!provider?.providerConfig &&
      field.isEncrypted &&
      String(encryptedFieldPreview).trim().length > 0 &&
      String(value ?? "").trim().length === 0 &&
      !readOnly;
    // null clears an optional secret (say, an OAuth-only provider's API key); blank keeps it.
    const clearing = configForm[field.fieldName] === null;
    const savedValue = hasSavedEncryptedValue && (
      <div className="flex items-center gap-2">
        <div
          className={cn(
            "min-w-0 flex-1 truncate rounded-lg bg-fill px-3 py-2 font-mono text-[13px] text-fg-3",
            clearing && "text-fg-4 line-through",
          )}
        >
          {encryptedFieldPreview}
        </div>
        {!field.isRequired && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
              markSettingsDirty();
              setConfigForm((current) => ({
                ...current,
                [field.fieldName]: clearing ? undefined : null,
              }));
            }}
          >
            {clearing ? "Keep" : "Clear"}
          </Button>
        )}
      </div>
    );
    const savedValueHint = hasSavedEncryptedValue && (
      <p className="text-[13px] text-fg-3">
        {clearing
          ? "The saved value is removed when you save."
          : "Current value is masked above. Leave this blank to keep it, or enter a new one to replace it."}
      </p>
    );

    if (field.fieldType === "password") {
      return (
        <div key={field.fieldName} className={cn("space-y-2", readOnly && "opacity-60")}>
          <div className="flex items-center gap-2">
            <Label htmlFor={field.fieldName}>
              {field.fieldLabel}
              {field.isRequired && !readOnly && <span className="text-destructive">*</span>}
            </Label>
            {field.isEncrypted && <Lock className="size-3.5 text-fg-4" />}
          </div>
          {savedValue}
          <Input
            id={field.fieldName}
            type="password"
            placeholder={hasSavedEncryptedValue ? "Enter new value to replace" : field.fieldLabel}
            value={value}
            onChange={(e) => {
              markSettingsDirty();
              setConfigForm((current) => ({
                ...current,
                [field.fieldName]: e.target.value,
              }));
            }}
            required={field.isRequired && !readOnly}
            readOnly={readOnly}
            className={cn(readOnly && "cursor-default")}
          />
          {savedValueHint}
        </div>
      );
    }

    if (field.fieldType === "boolean") {
      return (
        <div key={field.fieldName} className={cn("space-y-2", readOnly && "opacity-60")}>
          <div className="flex items-center gap-2">
            <Label htmlFor={field.fieldName}>
              {field.fieldLabel}
              {field.isRequired && !readOnly && <span className="text-destructive">*</span>}
            </Label>
            {field.isEncrypted && <Lock className="size-3.5 text-fg-4" />}
          </div>
          <Switch
            id={field.fieldName}
            checked={value === true || value === "true"}
            disabled={readOnly}
            onCheckedChange={(checked) => {
              if (readOnly) return;
              markSettingsDirty();
              setConfigForm((current) => ({ ...current, [field.fieldName]: checked }));
            }}
          />
        </div>
      );
    }

    if (field.fieldType === "select" && field.options) {
      return (
        <div key={field.fieldName} className={cn("space-y-2", readOnly && "opacity-60")}>
          <div className="flex items-center gap-2">
            <Label htmlFor={field.fieldName}>
              {field.fieldLabel}
              {field.isRequired && !readOnly && <span className="text-destructive">*</span>}
            </Label>
            {field.isEncrypted && <Lock className="size-3.5 text-fg-4" />}
          </div>
          {readOnly ? (
            <Input
              value={field.options.find((o) => o.value === value)?.label ?? value}
              readOnly
              className="cursor-default"
            />
          ) : (
            <Select
              value={value}
              onValueChange={(val) => {
                markSettingsDirty();
                setConfigForm((current) => ({ ...current, [field.fieldName]: val }));
              }}
            >
              <SelectTrigger>
                <SelectValue placeholder={`Select ${field.fieldLabel}`} />
              </SelectTrigger>
              <SelectContent>
                {field.options.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>
      );
    }

    return (
      <div key={field.fieldName} className={cn("space-y-2", readOnly && "opacity-60")}>
        <div className="flex items-center gap-2">
          <Label htmlFor={field.fieldName}>
            {field.fieldLabel}
            {field.isRequired && !readOnly && <span className="text-destructive">*</span>}
          </Label>
          {field.isEncrypted && <Lock className="size-3.5 text-fg-4" />}
        </div>
        {savedValue}
        <Input
          id={field.fieldName}
          type={field.fieldType === "number" ? "number" : field.fieldType}
          placeholder={hasSavedEncryptedValue ? "Enter new value to replace" : field.fieldLabel}
          value={value}
          onChange={(e) => {
            markSettingsDirty();
            setConfigForm((current) => ({
              ...current,
              [field.fieldName]: e.target.value,
            }));
          }}
          required={field.isRequired && !readOnly}
          readOnly={readOnly}
          className={cn(readOnly && "cursor-default")}
        />
        {savedValueHint}
      </div>
    );
  };

  const newMachineProfileKey = getMachineProfileKey(newMachineProfile.name);
  const duplicateMachineProfile = machineProfiles?.find(
    (profile) => getMachineProfileKey(profile.name) === newMachineProfileKey,
  );

  if (!ready) {
    return (
      <DashboardShell>
        <div className="flex h-64 items-center justify-center">
          <Skeleton className="h-8 w-48 bg-fill" />
        </div>
      </DashboardShell>
    );
  }

  const status = provider ? providerStatus(provider) : null;
  const statusText = !provider
    ? ""
    : status?.state === "ready"
      ? status.label === "User accounts only"
        ? "Users can start workspaces here once they connect their own account."
        : "Users can start workspaces here."
      : status?.state === "setup"
        ? !provider.providerConfig
          ? "Save working credentials below so workspaces can start."
          : hasAccessModes
            ? "Add an API key or an OAuth client below and save."
            : "Fill in the missing settings below and save."
        : provider.providerConfig && status?.label !== "Needs setup"
          ? "Hidden from users. Turn it on when you're ready."
          : "Hidden from users. Save working credentials before turning it on.";
  const savedSetupScripts = setupDefaults?.filter((entry) => entry.commands.length > 0).length ?? 0;

  const saveButton = (
    <Button onClick={handleSaveSettings} disabled={!resolvedProviderTypeId || isSavingConfig}>
      {isSavingConfig ? <Loader2 className="animate-spin" /> : null}
      {isSavingConfig ? "Saving…" : "Save settings"}
    </Button>
  );

  return (
    <DashboardShell>
      <DashboardHeader
        heading={provider?.name ?? <span className="sr-only">Loading provider</span>}
        text="General and Credentials save with Save settings. Everything else saves on its own."
        icon={
          provider ? (
            <span className="flex size-10 items-center justify-center rounded-lg bg-fill">
              <Image
                src={getIcon(provider.providerKey)}
                alt=""
                width={20}
                height={20}
                className="size-5 object-contain"
              />
            </span>
          ) : (
            // The name comes with the provider: hold the icon's and title's places until then.
            <>
              <Skeleton className="size-10 rounded-lg bg-fill-2" />
              <Skeleton className="h-8 w-40 bg-fill-2" />
            </>
          )
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <Button asChild variant="ghost" className="text-fg-3">
            <Link href={"/admin/providers" as Route}>
              <ChevronLeft />
              All providers
            </Link>
          </Button>
          {saveButton}
        </div>
      </DashboardHeader>

      {isLoadingProvider ? (
        <ProviderSkeleton />
      ) : (
        <div className="space-y-12">
          <Panel>
            <PanelRow className="gap-4">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <Label htmlFor="provider-enabled" className="text-[14px] font-medium text-fg">
                    Available to users
                  </Label>
                  {status ? <StatusDot tone={status.tone}>{status.label}</StatusDot> : null}
                </div>
                <p className="mt-0.5 text-[13px] text-fg-3">{statusText}</p>
              </div>
              <Switch
                id="provider-enabled"
                checked={provider?.isEnabled}
                disabled={!provider?.isEnabled && !provider?.providerConfig}
                onCheckedChange={handleToggleProvider}
              />
            </PanelRow>
          </Panel>

          <section className="space-y-4">
            <SectionHeading title="General" />
            <div className={formPanel}>
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="provider-name">Name</Label>
                  <Input
                    id="provider-name"
                    value={providerName}
                    onChange={(e) => {
                      markSettingsDirty();
                      setProviderName(e.target.value);
                    }}
                    placeholder="Railway"
                  />
                </div>
                <div className="space-y-2">
                  <Label>Type</Label>
                  <Input value={selectedProviderType?.displayName ?? "Unknown"} disabled readOnly />
                </div>
              </div>
              {provider?.supportsRegions && (
                <div className="mt-5 flex items-center justify-between gap-4 border-t border-line pt-5">
                  <div className="space-y-1">
                    <Label htmlFor="region-selection" className="text-[14px] font-medium text-fg">
                      Users pick a region
                    </Label>
                    <p className="text-[13px] text-fg-3">
                      Off means every workspace runs in the default region.
                    </p>
                  </div>
                  <Switch
                    id="region-selection"
                    checked={allowUserRegionSelection}
                    onCheckedChange={(checked) => {
                      markSettingsDirty();
                      setAllowUserRegionSelection(checked);
                    }}
                  />
                </div>
              )}
            </div>
          </section>

          <section className="space-y-4">
            <SectionHeading
              title="Credentials"
              description={
                provider?.providerConfig
                  ? "Encrypted at rest. Leave a secret blank to keep the saved one."
                  : "Nothing saved yet."
              }
            />

            {providerKey in CLOUD_GUIDES && (
              <div className="space-y-2 rounded-lg border border-line bg-fill p-4 text-sm">
                <p className="font-medium text-fg">{CLOUD_GUIDES[providerKey].title}</p>
                <p className="text-fg-3">{CLOUD_GUIDES[providerKey].text}</p>
                <a
                  href={CLOUD_GUIDES[providerKey].href}
                  target="_blank"
                  rel="noreferrer"
                  className="font-medium text-primary underline underline-offset-4"
                >
                  Setup guide
                </a>
              </div>
            )}

            <div className={formPanel}>
              {!resolvedProviderTypeId && (
                <p className="mb-4 text-[13.5px] text-fg-3">
                  No provider type matches this entry. Check that its key maps to a registered
                  provider type.
                </p>
              )}

              {resolvedProviderTypeId && isLoadingFields && (
                <div className="mt-4 space-y-4">
                  <Skeleton className="h-12 w-full bg-fill" />
                  <Skeleton className="h-12 w-full bg-fill" />
                </div>
              )}

              {hasAccessModes && resolvedProviderTypeId ? (
                <div className="space-y-2">
                  <p className="text-[14px] font-medium text-fg">Workspaces run on</p>
                  <Seg
                    ariaLabel="Where workspaces run"
                    options={[
                      { value: "apiKey", label: "Your API key" },
                      { value: "oauth", label: "OAuth application" },
                    ]}
                    value={accessMode}
                    onChange={(mode) => {
                      markSettingsDirty();
                      setAccessMode(mode);
                    }}
                  />
                  <p className="text-[13px] text-fg-3">
                    {accessMode === "apiKey"
                      ? `Every workspace runs on this deployment's ${accessProviderName} account.`
                      : `Each user connects their own ${accessProviderName} account with OAuth, and ${accessProviderName} bills them directly.`}
                  </p>
                  {provider?.providerConfig &&
                  accessMode !== savedAccessMode(provider.providerConfig.config) ? (
                    <p className="text-[13px] text-[#fb923c]">
                      {accessMode === "oauth"
                        ? "Saving removes the API key settings."
                        : "Saving removes the OAuth app, so connected users can't launch on their own accounts."}
                    </p>
                  ) : null}
                </div>
              ) : null}

              {resolvedProviderTypeId && selectedProviderFields && (
                <div className={cn("grid gap-4 md:grid-cols-2", hasAccessModes && "mt-5")}>
                  {hasAccessModes && accessMode === "oauth" ? (
                    <>
                      <div className="space-y-4">
                        {visibleFields.map((field) => renderField(field))}
                      </div>
                      {provider?.oauthCallbackUrl ? (
                        <ProviderOAuthGuide
                          callbackUrl={provider.oauthCallbackUrl}
                          connectedUserCount={provider.connectedUserCount}
                          providerName={accessProviderName}
                        />
                      ) : null}
                    </>
                  ) : (
                    visibleFields.map((field) => renderField(field))
                  )}
                </div>
              )}

              {resolvedProviderTypeId ? (
                <div className="mt-5 flex justify-end border-t border-line pt-4">{saveButton}</div>
              ) : null}
            </div>
          </section>

          {hasAccessModes && accessMode === "oauth" ? null : (
            <ProviderWebhookGuide
              providerKey={providerKey || selectedProviderType?.name || ""}
              providerName={selectedProviderType?.displayName ?? provider?.name ?? "this provider"}
            />
          )}

          {providerKey === "aws" && provider?.providerConfig && (
            <AwsAccessProfiles
              configId={provider.providerConfig.id}
              profiles={awsAccessProfileSchema
                .array()
                .parse(provider.providerConfig.config.accessProfiles ?? [])}
              disabled={!provider.providerConfig.config.subnetId}
              onSaved={refreshProviderQueries}
            />
          )}

          <section className="space-y-4">
            <SectionHeading
              title="Machine sizes"
              count={machineProfiles?.length || undefined}
              description="Each size has a stable key for the SDK. Free users get the smallest enabled size."
            />

            {provider && (
              <div className="grid gap-x-8 gap-y-5 md:grid-cols-2">
                <div className="space-y-2">
                  <Label>Size choice</Label>
                  <Seg
                    ariaLabel="Machine size choice"
                    options={MACHINE_SELECTION_MODES.map((mode) => ({
                      value: mode.value,
                      label: mode.label,
                    }))}
                    value={provider.machineSelectionPolicy.mode}
                    onChange={(mode) => {
                      if (mode === provider.machineSelectionPolicy.mode) return;
                      updateMachineSettings.mutate({
                        id: provider.id,
                        machineSelectionPolicy: { mode },
                      });
                    }}
                    className="flex w-full sm:w-fit"
                  />
                  <p className="text-[13px] text-fg-3">
                    Saves right away. Default size only runs every workspace on the default.
                  </p>
                </div>
                {/* Region-capable providers show their regions instead. */}
                {!provider.supportsRegions && (
                  <div className="space-y-2">
                    <Label htmlFor="provider-location">Location shown to users</Label>
                    <Input
                      key={provider.location ?? ""}
                      id="provider-location"
                      defaultValue={provider.location ?? ""}
                      placeholder="EU"
                      onBlur={(event) => {
                        const location = event.target.value.trim() || null;
                        if (location !== provider.location) {
                          updateMachineSettings.mutate({ id: provider.id, location });
                        }
                      }}
                    />
                    <p className="text-[13px] text-fg-3">
                      Optional. Where your provider account runs sandboxes.
                    </p>
                  </div>
                )}
              </div>
            )}

            {machineProfiles && machineProfiles.length > 0 ? (
              <Panel className="max-h-[36rem] overflow-y-auto">
                {machineProfiles.map((profile) => {
                  const unpriced = pricesShown && profile.priceMicrosPerHour === null;
                  const options = Object.entries(profile.providerOptions)
                    .map(
                      ([key, value]) =>
                        `${key}=${typeof value === "object" ? JSON.stringify(value) : String(value)}`,
                    )
                    .join(" ");
                  return (
                    <PanelRow
                      key={profile.id}
                      className="flex-col items-stretch md:flex-row md:items-center"
                    >
                      <div className={cn("min-w-0 flex-1", !profile.isEnabled && "opacity-50")}>
                        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                          <span className="text-[14px] font-medium text-fg">{profile.name}</span>
                          <span className="font-mono text-[12.5px] text-fg-4">{profile.key}</span>
                          {profile.isDefault && <StatusDot tone="busy">Default</StatusDot>}
                        </div>
                        <p className="mt-0.5 truncate text-[13px] text-fg-3">
                          {[formatMachineSize(profile), options || "Provider-managed resources"]
                            .filter(Boolean)
                            .join(" · ")}
                        </p>
                        {unpriced && (
                          <p className="mt-0.5 text-[13px] text-[#fb923c]">
                            No price yet, so it can't start.
                          </p>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-2 max-md:justify-between">
                        {pricesShown && (
                          <div className="relative w-28">
                            <span className="pointer-events-none absolute inset-y-0 left-2.5 flex items-center text-[13px] text-fg-3">
                              $
                            </span>
                            <Input
                              key={profile.priceMicrosPerHour ?? "unpriced"}
                              type="number"
                              min={0}
                              step="0.001"
                              className={cn(
                                "h-8 pr-8 pl-6 font-mono text-[13px] tabular-nums",
                                unpriced && "ring-1 ring-[#fb923c]/50",
                              )}
                              aria-label={`${profile.name} price per hour`}
                              placeholder="–"
                              defaultValue={
                                profile.priceMicrosPerHour === null
                                  ? ""
                                  : profile.priceMicrosPerHour / 1_000_000
                              }
                              onBlur={(event) => {
                                const value = event.target.value.trim();
                                const microsPerHour =
                                  value === "" ? null : Math.round(Number(value) * 1_000_000);
                                if (microsPerHour !== null && !Number.isFinite(microsPerHour))
                                  return;
                                if (microsPerHour !== profile.priceMicrosPerHour) {
                                  setMachineProfilePrice.mutate({
                                    id: profile.id,
                                    microsPerHour,
                                  });
                                }
                              }}
                            />
                            <span className="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-[13px] text-fg-3">
                              /h
                            </span>
                          </div>
                        )}
                        <div className="flex items-center gap-2">
                          {/* Fixed slot so the switches line up whether or not a row is the default. */}
                          <div className="flex w-[6.5rem] justify-end">
                            {!profile.isDefault && profile.isEnabled && (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="text-fg-3"
                                onClick={() =>
                                  updateMachineProfile.mutate({ id: profile.id, isDefault: true })
                                }
                              >
                                Make default
                              </Button>
                            )}
                          </div>
                          <Switch
                            checked={profile.isEnabled}
                            onCheckedChange={(isEnabled) =>
                              updateMachineProfile.mutate({ id: profile.id, isEnabled })
                            }
                            aria-label={`${profile.isEnabled ? "Disable" : "Enable"} ${profile.name}`}
                          />
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            className="size-8 text-fg-3 hover:text-destructive"
                            onClick={() => deleteMachineProfile.mutate(profile.id)}
                            aria-label={`Delete ${profile.name}`}
                          >
                            <Trash2 className="size-4" />
                          </Button>
                        </div>
                      </div>
                    </PanelRow>
                  );
                })}
              </Panel>
            ) : null}

            {machineFields.length > 0 ? (
              <div className={formPanel}>
                <p className="mb-4 text-[14px] font-medium text-fg">New size</p>
                <div className="grid gap-4 md:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="machine-name">Name</Label>
                    <Input
                      id="machine-name"
                      value={newMachineProfile.name}
                      placeholder="Standard"
                      onChange={(event) =>
                        setNewMachineProfile((current) => ({
                          ...current,
                          name: event.target.value,
                        }))
                      }
                    />
                    {newMachineProfileKey && (
                      <p className="text-[13px] text-fg-3">
                        SDK key <code className="font-mono text-fg-2">{newMachineProfileKey}</code>
                      </p>
                    )}
                    {duplicateMachineProfile && (
                      <p className="text-[13px] text-destructive">
                        A size named {duplicateMachineProfile.name} already exists.
                      </p>
                    )}
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-2">
                      <Label htmlFor="machine-vcpus">vCPUs</Label>
                      <Input
                        id="machine-vcpus"
                        type="number"
                        value={newMachineProfile.vcpus}
                        placeholder="4"
                        onChange={(event) =>
                          setNewMachineProfile((current) => ({
                            ...current,
                            vcpus: event.target.value,
                          }))
                        }
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="machine-memory">Memory (GB)</Label>
                      <Input
                        id="machine-memory"
                        type="number"
                        value={newMachineProfile.memoryGb}
                        placeholder="8"
                        onChange={(event) =>
                          setNewMachineProfile((current) => ({
                            ...current,
                            memoryGb: event.target.value,
                          }))
                        }
                      />
                    </div>
                    <p className="col-span-2 text-[13px] text-fg-3">
                      What the provider really provisions. Shown to users.
                    </p>
                  </div>
                  {machineFields.map((field) => {
                    const [parent, child] = field.path.split(".");
                    const value = child
                      ? newMachineProfile.providerOptions[parent]?.[child]
                      : newMachineProfile.providerOptions[parent];
                    return (
                      <div key={field.path} className="space-y-2">
                        <Label>{field.label}</Label>
                        {field.type === "select" ? (
                          <Select
                            value={String(value ?? "")}
                            onValueChange={(nextValue) =>
                              setNewMachineProfile((current) => ({
                                ...current,
                                providerOptions: setNestedOption(
                                  current.providerOptions,
                                  field.path,
                                  nextValue,
                                ),
                              }))
                            }
                          >
                            <SelectTrigger className="w-full">
                              <SelectValue placeholder={`Select ${field.label.toLowerCase()}`} />
                            </SelectTrigger>
                            <SelectContent>
                              {field.options?.map((option) => (
                                <SelectItem key={option} value={option}>
                                  {option}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        ) : (
                          <Input
                            type={field.type ?? "text"}
                            value={String(value ?? "")}
                            placeholder={field.placeholder}
                            onChange={(event) =>
                              setNewMachineProfile((current) => ({
                                ...current,
                                providerOptions: setNestedOption(
                                  current.providerOptions,
                                  field.path,
                                  event.target.value,
                                ),
                              }))
                            }
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
                <div className="mt-5 flex items-center justify-between gap-4 border-t border-line pt-4">
                  <label className="flex items-center gap-2.5 text-[13px] text-fg-2">
                    <Switch
                      checked={newMachineProfile.isDefault}
                      onCheckedChange={(isDefault) =>
                        setNewMachineProfile((current) => ({ ...current, isDefault }))
                      }
                    />
                    Make it the default
                  </label>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={
                      !provider?.id ||
                      !newMachineProfile.name ||
                      !newMachineProfileKey ||
                      !!duplicateMachineProfile ||
                      createMachineProfile.isPending
                    }
                    onClick={() =>
                      provider?.id &&
                      createMachineProfile.mutate({
                        cloudProviderId: provider.id,
                        ...newMachineProfile,
                        vcpus: Number(newMachineProfile.vcpus) || null,
                        memoryGb: Number(newMachineProfile.memoryGb) || null,
                      })
                    }
                  >
                    {createMachineProfile.isPending ? (
                      <Loader2 className="animate-spin" />
                    ) : (
                      <Plus />
                    )}
                    Add size
                  </Button>
                </div>
              </div>
            ) : (
              <p className="text-[13.5px] text-fg-3">
                {provider?.name} sets machine resources itself, so there are no sizes to add here.
              </p>
            )}
          </section>

          {provider?.supportsRegions && (
            <section className="space-y-4">
              <SectionHeading
                title="Regions"
                count={provider.regions?.length || undefined}
                description="Turning a region off hides it from new workspaces."
              />
              {provider.regions?.length ? (
                <Panel className="max-h-[28rem] overflow-y-auto">
                  {provider.regions.map((region) => (
                    <PanelRow key={region.id}>
                      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-fill">
                        <MapPin className="size-4 text-fg-3" />
                      </span>
                      <div className={cn("min-w-0 flex-1", !region.isEnabled && "opacity-60")}>
                        <p className="flex min-w-0 items-baseline gap-2">
                          <span className="truncate text-[14px] font-medium text-fg">
                            {region.name}
                          </span>
                          <span className="shrink-0 font-mono text-[12.5px] text-fg-4">
                            {region.externalRegionIdentifier}
                          </span>
                        </p>
                        <p className="mt-0.5 truncate text-[13px] text-fg-3">{region.location}</p>
                      </div>
                      <Switch
                        checked={region.isEnabled}
                        aria-label={`${region.isEnabled ? "Disable" : "Enable"} ${region.name}`}
                        onCheckedChange={(checked) =>
                          toggleRegion.mutate({
                            id: region.id,
                            isEnabled: checked,
                          })
                        }
                      />
                    </PanelRow>
                  ))}
                </Panel>
              ) : null}

              <div className={formPanel}>
                <p className="mb-4 text-[14px] font-medium text-fg">New region</p>
                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  <div className="space-y-2">
                    <Label htmlFor="region-name">Name</Label>
                    <Input
                      id="region-name"
                      value={newRegion.name}
                      onChange={(e) => setNewRegion({ ...newRegion, name: e.target.value })}
                      placeholder="US West"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="location">Location</Label>
                    <Input
                      id="location"
                      value={newRegion.location}
                      onChange={(e) => setNewRegion({ ...newRegion, location: e.target.value })}
                      placeholder="California"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="external-id">Provider ID</Label>
                    <Input
                      id="external-id"
                      value={newRegion.externalRegionIdentifier}
                      onChange={(e) =>
                        setNewRegion({
                          ...newRegion,
                          externalRegionIdentifier: e.target.value,
                        })
                      }
                      placeholder="us-west-2"
                      className="font-mono text-[13px]"
                    />
                  </div>
                </div>
                <div className="mt-5 flex justify-end border-t border-line pt-4">
                  <Button
                    variant="secondary"
                    onClick={() => {
                      if (!provider?.id) {
                        toast.error("Select a provider first.");
                        return;
                      }
                      createRegion.mutate({
                        cloudProviderId: provider.id,
                        ...newRegion,
                      });
                    }}
                    disabled={
                      !newRegion.name ||
                      !newRegion.location ||
                      !newRegion.externalRegionIdentifier ||
                      createRegion.isPending
                    }
                  >
                    {createRegion.isPending ? <Loader2 className="animate-spin" /> : <Plus />}
                    Add region
                  </Button>
                </div>
              </div>
            </section>
          )}

          <section className="space-y-4">
            <SectionHeading
              title="Setup script"
              count={savedSetupScripts || undefined}
              description="Runs in the repository after the agent starts. A failure never blocks the workspace."
            />
            <div className={cn(formPanel, "space-y-4")}>
              <div className="max-w-sm space-y-2">
                <Label>Applies to</Label>
                <Select value={setupAgentTypeId} onValueChange={setSetupAgentTypeId}>
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All agents on this provider</SelectItem>
                    {agentTypes
                      ?.filter((agent) => agent.isEnabled)
                      .map((agent) => (
                        <SelectItem key={agent.id} value={agent.id}>
                          {agent.name}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="workspace-setup-script">Shell script</Label>
                <Textarea
                  id="workspace-setup-script"
                  value={setupScript}
                  onChange={(event) => setSetupScript(event.target.value)}
                  placeholder={"npm install\n./scripts/bootstrap.sh"}
                  className="min-h-36 font-mono text-[13px]"
                  spellCheck={false}
                />
                <p className="text-[13px] text-fg-3">
                  Runs before commands sent through the SDK. Logs go to{" "}
                  <code className="font-mono text-fg-2">~/.gitterm/setup</code>.
                </p>
              </div>
              <div className="flex justify-end border-t border-line pt-4">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={!provider?.id || setSetupDefault.isPending}
                  onClick={() =>
                    provider?.id &&
                    setSetupDefault.mutate({
                      cloudProviderId: provider.id,
                      agentTypeId: setupAgentTypeId === "all" ? null : setupAgentTypeId,
                      commands: setupScript.trim() ? [setupScript.trim()] : [],
                    })
                  }
                >
                  {setSetupDefault.isPending ? (
                    <Loader2 className="animate-spin" />
                  ) : (
                    <ScrollText />
                  )}
                  Save script
                </Button>
              </div>
            </div>
          </section>
        </div>
      )}
    </DashboardShell>
  );
}

/** A labelled input as it loads. */
function fieldSkeleton(key: number) {
  return (
    <div key={key} className="space-y-2">
      <Skeleton className="h-3.5 w-20 bg-fill-2" />
      <Skeleton className="h-10 w-full rounded-lg bg-fill-2" />
    </div>
  );
}

/** The page's shape while the provider loads: availability, then its headed sections. */
function ProviderSkeleton() {
  return (
    <div className="space-y-12">
      <Panel>
        <PanelRow className="gap-4">
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton className="h-4 w-40 bg-fill-2" />
            <Skeleton className="h-3.5 w-72 max-w-full bg-fill-2" />
          </div>
          <Skeleton className="h-5 w-9 shrink-0 rounded-full bg-fill-2" />
        </PanelRow>
      </Panel>

      <section className="space-y-4">
        <SectionHeading title="General" />
        <div className={`${formPanel} grid grid-cols-1 gap-4 md:grid-cols-2`}>
          {[0, 1].map(fieldSkeleton)}
        </div>
      </section>

      <section className="space-y-4">
        <SectionHeading title="Credentials" />
        <div className={`${formPanel} space-y-4`}>
          <Skeleton className="h-3.5 w-80 max-w-full bg-fill-2" />
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">{[0, 1].map(fieldSkeleton)}</div>
        </div>
      </section>

      <section className="space-y-4">
        <SectionHeading title="Machine sizes" />
        <Panel>
          {[0, 1, 2].map((i) => (
            <PanelRow key={i}>
              <div className="min-w-0 flex-1 space-y-1.5">
                <Skeleton className="h-4 w-28 bg-fill-2" />
                <Skeleton className="h-3.5 w-40 bg-fill-2" />
              </div>
              <Skeleton className="h-8 w-24 shrink-0 rounded-lg bg-fill-2" />
            </PanelRow>
          ))}
        </Panel>
      </section>
    </div>
  );
}
