import { requireAuth } from "./orpc-shared.ts";
import { defineRoutePart } from "./route-parts.ts";
import { requireService } from "./segment3-handlers.ts";
import { runCheckedWorkGroupCall, type RawJsonBodySpec } from "./work-group-handlers.ts";

const ANSWER_RAW_BODY_SPEC: RawJsonBodySpec = {
  expectedTypes: { version: "number", received: "boolean" },
  allowedKeys: ["entryId", "text", "groupId", "version", "received"],
};

export const part = defineRoutePart({
  contractPart: "work-groups/answer",
  build({ guarded, serviceParts }) {
    return {
      workGroups: {
        answer: guarded.workGroups.answer.handler(({ input, context }) =>
          runCheckedWorkGroupCall(context, ANSWER_RAW_BODY_SPEC, () => {
            const { identity, boundAgentId } = requireAuth(context.auth);
            return requireService(serviceParts.workGroupAnswerService).answer(identity, input, boundAgentId);
          })),
      },
    };
  },
});
