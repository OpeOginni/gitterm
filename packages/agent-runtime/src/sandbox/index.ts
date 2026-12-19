import { createBlaxelSandboxTransport } from "./blaxel";
import { createBoatSandboxTransport } from "./boat";
import { createBoxdSandboxTransport } from "./boxd";
import { createComputeSdkSandboxTransport } from "./computesdk-router";
import { createDaytonaSandboxTransport } from "./daytona";
import { createE2BSandboxTransport } from "./e2b";
import { createExeDevSandboxTransport } from "./exedev";
import { createInstaboxSandboxTransport } from "./instabox";
import { createModalSandboxTransport } from "./modal";
import { createNamespaceSandboxTransport } from "./namespace";
import { createRailwaySandboxTransport } from "./railway";
import type { RefreshableSandboxAuth, SandboxTransport } from "./types";
import { createVercelSandboxTransport } from "./vercel";

export * from "./oom";
export * from "./types";
export * from "./webhooks";

/** Settings for providers usable with a caller-owned credential. AWS is managed-only. */
export type SandboxTransportConfig =
  | { provider: "e2b"; apiKey: string; template?: string; snapshot?: string }
  | {
      provider: "daytona";
      macModel?: string;
      windows?: string;
      gpu?: string;
      apiKey: string;
      target?: "us" | "eu";
      snapshot?: string;
      resources?: { cpu?: number; memory?: number; disk?: number };
      networkAccess?: boolean;
    }
  | {
      provider: "vercel";
      apiKey: string;
      teamId: string;
      projectId: string;
      runtime?: "node26" | "node24" | "node22" | "python3.13";
      vcpus?: number;
      snapshot?: string;
    }
  | (RefreshableSandboxAuth & {
      provider: "boat";
      /** Boat organization id, sent as `X-Boat-Org`. */
      org?: string;
      size?: "small" | "default" | "large" | "xlarge";
      snapshot?: string;
    })
  | {
      provider: "exedev";
      apiKey: string;
      image?: string;
      cpu?: number;
      memory?: string;
      disk?: string;
    }
  | {
      provider: "railway";
      apiKey: string;
      projectId: string;
      environmentId: string;
      apiUrl?: string;
      image?: string;
    }
  | {
      provider: "modal";
      windows?: boolean;
      tokenId: string;
      /** The token secret. */
      apiKey: string;
      environment?: string;
      image?: string;
      snapshot?: string;
      cpu?: number;
      memoryMiB?: number;
      gpu?: string;
    }
  | {
      provider: "blaxel";
      apiKey: string;
      workspace: string;
      image?: string;
      memory?: number;
      region?: string;
    }
  | {
      provider: "namespace";
      apiKey: string;
      region?: "us" | "eu";
      image?: string;
      vcpus?: number;
      memoryMb?: number;
      arch?: "amd64" | "arm64";
    }
  | {
      provider: "boxd";
      apiKey: string;
      region?: string;
      org?: string;
      baseURL?: string;
      image?: string;
      snapshot?: string;
      vcpu?: number;
      memory?: string;
    }
  | (RefreshableSandboxAuth & {
      provider: "instabox";
      orgId?: string;
      baseURL?: string;
      template?: string;
      snapshot?: string;
      vcpus?: number;
      memMiB?: number;
      gpu?: string;
      windows?: boolean;
      macOS?: boolean;
      acceptMinimumLease?: boolean;
    })
  | {
      provider: "computesdk";
      apiKey: string;
      providerOrder?: string[];
      image?: string;
      size?: string;
    };

export function createSandboxTransport(config: SandboxTransportConfig): SandboxTransport {
  switch (config.provider) {
    case "e2b":
      return createE2BSandboxTransport(config);
    case "daytona":
      return createDaytonaSandboxTransport(config);
    case "vercel":
      return createVercelSandboxTransport(config);
    case "boat":
      return createBoatSandboxTransport(config);
    case "exedev":
      return createExeDevSandboxTransport(config);
    case "railway":
      return createRailwaySandboxTransport(config);
    case "modal":
      return createModalSandboxTransport(config);
    case "blaxel":
      return createBlaxelSandboxTransport(config);
    case "namespace":
      return createNamespaceSandboxTransport(config);
    case "boxd":
      return createBoxdSandboxTransport(config);
    case "instabox":
      return createInstaboxSandboxTransport(config);
    case "computesdk":
      return createComputeSdkSandboxTransport(config);
  }
}
