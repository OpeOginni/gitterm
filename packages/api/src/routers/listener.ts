import { router } from "../index";
import { githubWebhookRouter } from "./github/webhook";
import { workspaceEventsRouter } from "./workspace/events";
import { e2bWebhookRouter } from "./e2b/webhook";
import { daytonaWebhookRouter } from "./daytona/webhook";
import { boatWebhookRouter } from "./boat/webhook";
import { instaboxWebhookRouter } from "./instabox/webhook";

export const listenerRouter = router({
  e2b: e2bWebhookRouter,
  daytona: daytonaWebhookRouter,
  boat: boatWebhookRouter,
  instabox: instaboxWebhookRouter,
  github: githubWebhookRouter,
  workspace: workspaceEventsRouter,
});

export type ListenerRouter = typeof listenerRouter;
