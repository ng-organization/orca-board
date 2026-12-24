import { dispatchAlertOpened } from "./alerts-handlers.ts";
import { defineRoutePart } from "./route-parts.ts";

export const part = defineRoutePart({
  contractPart: "alerts/alerts-opened",
  build: ({ guarded, alertsService }) => ({
    alerts: {
      reportOpened: guarded.alerts.reportOpened.handler(({ input, context }) =>
        dispatchAlertOpened(alertsService, context.auth?.deviceId ?? null, input),
      ),
    },
  }),
});
