import { EventEmitter } from "node:events";
import { workspace } from "@gitterm/db/schema/workspace";

type WorkspaceStatus = typeof workspace.$inferSelect.status;

export type WorkspaceStatusEvent = {
  workspaceId: string;
  status: WorkspaceStatus;
  updatedAt: Date;
  userId: string;
  workspaceDomain: string;
};

const emitter = new EventEmitter();
emitter.setMaxListeners(0);

const EVENT_NAME = "workspace-status";

export const workspaceEventEmitter = emitter;
export const WORKSPACE_STATUS_EVENT = EVENT_NAME;

export const WORKSPACE_EVENTS = {
  emitStatus(payload: WorkspaceStatusEvent) {
    emitter.emit(EVENT_NAME, payload);
  },
  /** Tell open dashboards about workspaces a status update changed. Dates may arrive serialized. */
  emitUpdated(
    rows: Array<
      Omit<WorkspaceStatusEvent, "workspaceId" | "updatedAt"> & {
        id: string;
        updatedAt: Date | string;
      }
    >,
  ) {
    for (const { id, status, updatedAt, userId, workspaceDomain } of rows)
      this.emitStatus({
        workspaceId: id,
        status,
        updatedAt: new Date(updatedAt),
        userId,
        workspaceDomain,
      });
  },
  onStatus(workspaceId: string, listener: (payload: WorkspaceStatusEvent) => void) {
    const scopedListener = (payload: WorkspaceStatusEvent) => {
      if (payload.workspaceId === workspaceId) {
        listener(payload);
      }
    };

    emitter.on(EVENT_NAME, scopedListener);
    return () => {
      emitter.off(EVENT_NAME, scopedListener);
    };
  },
  subscribe(listener: (payload: WorkspaceStatusEvent) => void) {
    emitter.on(EVENT_NAME, listener);
    return () => {
      emitter.off(EVENT_NAME, listener);
    };
  },
};
