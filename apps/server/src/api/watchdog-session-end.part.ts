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
          let targetTerminalId = input.terminalId;
          if (auth.identity.kind !== "owner") {
            const boundAgentId =
              auth.boundAgentId ??
              (auth.identity.kind === "standalone_agent" ? auth.identity.agentId : null);
            if (
              boundAgentId === null ||
              (targetTerminalId !== undefined &&
                normalizeSelfRef(boundAgentId) !== normalizeSelfRef(targetTerminalId))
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
            targetTerminalId = boundAgentId;
          } else if (targetTerminalId === undefined) {
            throw new ORPCError("BAD_REQUEST", {
              status: 400,
              message: "INVALID_INPUT",
              data: {
                params: { field: "terminalId", procedure: "watchdog.sessionEnd" },
                retryable: false,
              },
            });
          }
          workGroupService.recordSessionEnd?.(targetTerminalId, input.reason);
          return { recorded: true };
        }),
      },
    };
  },
});
