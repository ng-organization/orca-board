import { requireAuth } from "./orpc-shared.ts";
import { defineRoutePart } from "./route-parts.ts";
import { requireService } from "./segment3-handlers.ts";
import { runCheckedWorkGroupCall, unwrapWorkGroupResult, type RawJsonBodySpec } from "./work-group-handlers.ts";

const ANSWER_RAW_BODY_SPEC: RawJsonBodySpec = {
  expectedTypes: { version: "number", received: "boolean", undoable: "boolean", toLiaison: "boolean", notFound: "boolean" },
  allowedKeys: ["entryId", "text", "groupId", "version", "received", "undoable", "toLiaison", "notFound"],
};

const GROUP_ENTRY_RAW_BODY_SPEC: RawJsonBodySpec = {
  allowedKeys: ["groupId", "entryId"],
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
        undoAnswer: guarded.workGroups.undoAnswer.handler(({ input, context }) =>
          runCheckedWorkGroupCall(context, GROUP_ENTRY_RAW_BODY_SPEC, () => {
            const { identity } = requireAuth(context.auth);
            return requireService(serviceParts.workGroupAnswerService).undoAnswer(identity, input);
          })),
        checkAnswer: guarded.workGroups.checkAnswer.handler(({ input, context }) =>
          runCheckedWorkGroupCall(context, GROUP_ENTRY_RAW_BODY_SPEC, () => {
            const { identity } = requireAuth(context.auth);
            return requireService(serviceParts.workGroupAnswerService).checkAnswer(identity, input);
          })),
        listAsks: guarded.workGroups.listAsks.handler(({ context }) =>
          unwrapWorkGroupResult(requireService(serviceParts.workGroupAnswerService).listAsks(requireAuth(context.auth).identity))),
      },
    };
  },
});
