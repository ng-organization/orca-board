import { z } from "zod";
import { defineContractPart } from "../api-definition/contract-part.ts";
import { defineProcedure } from "../api-definition/procedure.ts";
import { InboxAnswerTextSchema, InboxEntryIdSchema } from "../questions/decision-item.ts";
import { WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID } from "./work-group-dispatch-schemas.ts";
import { WorkGroupDocGroupIdSchema, WorkGroupInboxEntrySchema } from "./work-group-schemas.ts";

/** One string rather than a union, so that the generated command takes it as plain text. */
const InboxGroupIdSchema = z.string().refine(
  (value) => value === WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID || WorkGroupDocGroupIdSchema.safeParse(value).success,
  `groupId must be a work group id or "${WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID}"`,
);

const AnswerWorkGroupInputSchema = z.strictObject({
  entryId: InboxEntryIdSchema,
  text: InboxAnswerTextSchema.describe('What to answer. When it starts with "-", write it as --text "- ..."'),
  groupId: InboxGroupIdSchema.optional(),
  version: z.number().int().min(1).optional(),
  received: z.boolean().default(false),
});

const AnswerWorkGroupOutputSchema = z.strictObject({
  status: z.enum(["answered", "already_answered", "superseded"]),
  entry: WorkGroupInboxEntrySchema,
});

const answerProcedure = defineProcedure({
  method: "POST",
  path: "/work-groups/answer",
  summary: "Answer a decide report and deliver the answer to the AI that asked",
  description:
    "Sends the answer to the AI that reported the decision (the current lead when a lead reported it, the liaison when nobody else is left) and then marks the inbox entry as answered. received=true only records an answer that was already given in the terminal. status is answered, already_answered (nothing is sent; entry holds the earlier answer), or superseded (nothing is sent; entry is the latest version of the question). Without groupId, a group role searches its own group and other callers search every inbox they may answer in. Returns 503 BACKEND_UNAVAILABLE when the answer could not be delivered or recorded; the entry then still counts as unanswered.",
  tags: ["work-groups"],
  access: { auth: "bearer", allowedIdentities: ["owner", "role", "standalone_agent"] },
  scope: { owner: "all", role: "bound_project", standaloneAgent: "self_only" },
  cli: { exposeToAiCli: true },
})
  .input(AnswerWorkGroupInputSchema)
  .output(AnswerWorkGroupOutputSchema);

export const part = defineContractPart({
  contract: { workGroups: { answer: answerProcedure } },
  commonSchemas: {
    AnswerWorkGroupInput: { schema: AnswerWorkGroupInputSchema },
    AnswerWorkGroupOutput: { schema: AnswerWorkGroupOutputSchema },
  },
  cliAliases: { "workGroups.answer": [["work-group", "answer"]] },
  cliSummaryKeys: { "workGroups.answer": "work_group_answer.command_summary" },
  values: { AnswerWorkGroupInputSchema, AnswerWorkGroupOutputSchema },
});

declare module "../api-definition/contract-part.ts" {
  interface ContractPartRegistry {
    readonly "work-groups/answer": typeof part;
  }
}
