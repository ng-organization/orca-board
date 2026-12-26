import { defineRoutePart } from "./route-parts.ts";

export const part = defineRoutePart({
  contractPart: "work-groups/watchdog-session-end",
  build({ guarded, workGroupService }) {
    return {
      watchdog: {
        sessionEnd: guarded.watchdog.sessionEnd.handler(({ input }) => {
          workGroupService.recordSessionEnd?.(input.terminalId, input.reason);
          return { recorded: true };
        }),
      },
    };
  },
});
