import {
  acquisitionEventProperties,
  acquisitionPersonProperties,
  analyticsPath,
  eventProperties,
  sanitizeAcquisition,
  type AcquisitionProperties,
  type AnalyticsEvents,
} from "./policy";

export type { AcquisitionProperties, AnalyticsEvents, WorkspaceProperties } from "./policy";

const FUNNEL_EVENTS = new Set<keyof AnalyticsEvents>([
  "install_command_copied",
  "auth_started",
  "auth_completed",
  "checkout_started",
  "checkout_returned",
]);

/** Adapter boundary keeps the SDK out of the application's initial bundle. */
export interface AnalyticsAdapter {
  init: (key: string, host: string, hasConsent: () => boolean) => void;
  optIn: () => void;
  optOut: () => void;
  reset: () => void;
  identify: (userId: string | null, setOnce?: Record<string, unknown>) => void;
  capture: (event: string, properties: Record<string, unknown>) => void;
  captureException: (error: unknown) => void;
}

interface AnalyticsConfig {
  enabled: boolean;
  key?: string;
  host?: string;
  hasConsent: () => boolean;
  isBrowser?: () => boolean;
  loadAdapter?: () => Promise<AnalyticsAdapter>;
}

function safely(fn: () => void) {
  try {
    fn();
  } catch {
    /* Analytics never breaks the product. */
  }
}

/** No SDK import, persistence, queued events, or network requests while disabled. */
export function createAnalytics(config: AnalyticsConfig) {
  let adapter: AnalyticsAdapter | undefined;
  let loading: Promise<AnalyticsAdapter> | undefined;
  let initialized = false;
  let active = false;
  let generation = 0;
  let acquisition: AcquisitionProperties | null = null;
  const listeners = new Set<() => void>();
  const isBrowser = config.isBrowser ?? (() => typeof window !== "undefined");
  const enabled = config.enabled && !!config.key && !!config.host;
  const hasPermission = () => {
    try {
      return enabled && isBrowser() && config.hasConsent();
    } catch {
      return false;
    }
  };
  const canTrack = () => active && initialized && hasPermission();
  const notify = () => listeners.forEach((listener) => listener());

  async function setConsent(granted: boolean) {
    const requestGeneration = ++generation;
    active = false;
    notify();
    if (!granted || !hasPermission()) {
      acquisition = null;
      if (initialized && adapter) {
        safely(() => adapter!.optOut());
        safely(() => adapter!.reset());
      }
      return;
    }
    try {
      if (!adapter) {
        loading ??= (
          config.loadAdapter ??
          (() => import("@gitterm/analytics/adapter").then((module) => module.posthogAdapter))
        )();
        adapter = await loading;
      }
      // Consent can change while the separate SDK chunk is downloading.
      if (requestGeneration !== generation || !hasPermission()) return;
      if (!initialized) {
        adapter.init(config.key!, config.host!, hasPermission);
        initialized = true;
      } else {
        adapter.optIn();
      }
      active = true;
      notify();
    } catch {
      loading = undefined;
      active = false;
      notify();
    }
  }

  return {
    setConsent,
    canTrack,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setAcquisition(next: AcquisitionProperties | null) {
      if (!next) {
        acquisition = null;
        return;
      }
      const safe = sanitizeAcquisition(next);
      acquisition = Object.keys(safe).length > 0 ? safe : null;
    },
    track<E extends keyof AnalyticsEvents>(event: E, properties: AnalyticsEvents[E]) {
      if (!canTrack()) return;
      const attribution =
        acquisition && FUNNEL_EVENTS.has(event)
          ? acquisitionEventProperties(acquisition, "funnel")
          : {};
      safely(() =>
        adapter!.capture(event, {
          ...attribution,
          ...eventProperties(event, properties),
          schema_version: 2,
        }),
      );
    },
    identify(userId: string | null) {
      if (!canTrack()) return;
      const setOnce = acquisition ? acquisitionPersonProperties(acquisition) : undefined;
      const hasSetOnce = setOnce && Object.keys(setOnce).length > 0;
      safely(() => adapter!.identify(userId, hasSetOnce ? setOnce : undefined));
    },
    captureException(error: unknown) {
      if (canTrack()) safely(() => adapter!.captureException(error));
    },
    pageview(pathname: string) {
      if (!canTrack()) return;
      const path = analyticsPath(pathname);
      const attribution = acquisition ? acquisitionEventProperties(acquisition, "pageview") : {};
      safely(() =>
        adapter!.capture("$pageview", {
          ...attribution,
          $current_url: path,
          $pathname: path,
          schema_version: 2,
        }),
      );
    },
  };
}
