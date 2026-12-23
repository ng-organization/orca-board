import { requireAuth, requireIdentity } from "./orpc-shared.ts";
import { defineRoutePart } from "./route-parts.ts";
import { requireService } from "./segment3-handlers.ts";
import { runCheckedWorkGroupCall, unwrapWorkGroupResult } from "./work-group-handlers.ts";

export const part = defineRoutePart({
  contractPart: "work-groups/journal",
  build({ guarded, serviceParts }) {
    const service = () => requireService(serviceParts.workJournalService);
    return {
      journal: {
        note: guarded.journal.note.handler(({ input, context }) =>
          runCheckedWorkGroupCall(context, { expectedTypes: { issue: "number" } }, () => {
            const { identity, boundAgentId } = requireAuth(context.auth);
            return service().note(identity, input, boundAgentId);
          })),
        listByIssue: guarded.journal.listByIssue.handler(({ input, context }) =>
          unwrapWorkGroupResult(Promise.resolve(service().listByIssue(requireIdentity(context.identity), input)))),
        listByTime: guarded.journal.listByTime.handler(({ input, context }) =>
          unwrapWorkGroupResult(Promise.resolve(service().listByTime(requireIdentity(context.identity), input)))),
        listOpen: guarded.journal.listOpen.handler(({ input, context }) =>
          unwrapWorkGroupResult(Promise.resolve(service().listOpen(requireIdentity(context.identity), input)))),
      },
    };
  },
});
