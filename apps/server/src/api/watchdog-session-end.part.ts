import { ORPCError } from "@orpc/server";
import { requireAuth } from "./orpc-shared.ts";
import { defineRoutePart } from "./route-parts.ts";

function normalizeSelfRef(ref: string): string {
  return ref.replace(/^m1:/u, "");
}

export const part = defineRoutePart({
  contractPart: "work-groups/watchdog-session-end",
  build({ guarded, workGroupService, logger, recentErrorsService }) {
    return {
      watchdog: {
        sessionEnd: guarded.watchdog.sessionEnd.handler(({ input, context }) => {
          const auth = requireAuth(context.auth, {
            step: "watchdog.sessionEnd",
            logger,
            recentErrors: recentErrorsService,
          });
          if (auth.identity.kind !== "owner") {
            const boundAgentId =
              auth.boundAgentId ??
              (auth.identity.kind === "standalone_agent" ? auth.identity.agentId : null);
            if (
              boundAgentId === null ||
              normalizeSelfRef(boundAgentId) !== normalizeSelfRef(input.terminalId)
            ) {
              throw new ORPCError("FORBIDDEN", {
                status: 403,
                message: "FORBIDDEN",
                data: {
                  params: { identity: auth.identity.kind, procedure: "watchdog.sessionEnd" },
                  retryable: false,
                  aiHint: "request_owner_action",
                },
              });
            }
          }
          workGroupService.recordSessionEnd?.(input.terminalId, input.reason);
          return { recorded: true };
        }),
      },
    };
  },
});
