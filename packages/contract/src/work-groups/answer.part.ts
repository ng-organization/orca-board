import { z } from "zod";
import { defineContractPart } from "../api-definition/contract-part.ts";
import { defineProcedure } from "../api-definition/procedure.ts";
import { InboxAnswerTextSchema, InboxEntryIdSchema } from "../questions/decision-item.ts";
import { IsoTimestampSchema, ProjectIdSchema } from "../shared/identifiers.ts";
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
  undoable: z.boolean().default(false),
  toLiaison: z.boolean().default(false),
  notFound: z.boolean().default(false),
});

const AnswerWorkGroupOutputSchema = z.strictObject({
  status: z.enum(["answered", "already_answered", "superseded", "pending", "not_found"]),
  entry: WorkGroupInboxEntrySchema,
});

const UndoAnswerInputSchema = z.strictObject({
  groupId: InboxGroupIdSchema,
  entryId: InboxEntryIdSchema,
});

const UndoAnswerOutputSchema = z.strictObject({
  status: z.enum(["undone", "already_answered", "nothing_pending"]),
  entry: WorkGroupInboxEntrySchema,
});

const CheckAnswerInputSchema = z.strictObject({
  groupId: InboxGroupIdSchema,
  entryId: InboxEntryIdSchema,
});

const CheckAnswerOutputSchema = z.strictObject({
  entry: WorkGroupInboxEntrySchema,
});

const ListAsksItemSchema = z.strictObject({
  groupId: InboxGroupIdSchema,
  projectId: ProjectIdSchema.nullable(),
  entry: WorkGroupInboxEntrySchema,
});

const UnreadableAskDocSchema = z.strictObject({
  groupId: InboxGroupIdSchema.nullable(),
  doc: z.enum(["index", "roster", "inbox"]),
});

const ListAsksOutputSchema = z.strictObject({
  now: IsoTimestampSchema,
  items: z.array(ListAsksItemSchema),
  unreadable: z.array(UnreadableAskDocSchema),
});

const answerProcedure = defineProcedure({
  method: "POST",
  path: "/work-groups/answer",
  summary: "Answer a decide report and deliver the answer to the AI that asked",
  description:
    "Sends the answer to the AI that reported the decision (the current lead when a lead reported it, the liaison when nobody else is left) and then marks the inbox entry as answered. When groupId is omitted, searches all work group inboxes and the dispatch inbox that the caller may answer (and fails if the entryId matches multiple inboxes). received=true only records an answer that was already given in the terminal. undoable=true (owner only) accepts the answer and waits limits.answer_undo_seconds before sending so it can be undone. toLiaison=true (owner only) sends directly to the liaison. notFound=true records that the AI checked and found no prior answer. Returns 503 when documents or terminals cannot be read, the asker's machine is offline, nobody live is available to receive the answer, or sending/recording fails. status is answered, already_answered (entry is the existing answered entry), superseded (entry is the latest version of the question), pending, or not_found.",
  tags: ["work-groups"],
  access: { auth: "bearer", allowedIdentities: ["owner", "role", "standalone_agent"] },
  scope: { owner: "all", role: "bound_project", standaloneAgent: "self_only" },
  cli: { exposeToAiCli: true },
})
  .input(AnswerWorkGroupInputSchema)
  .output(AnswerWorkGroupOutputSchema);

const undoAnswerProcedure = defineProcedure({
  method: "POST",
  path: "/work-groups/answer/undo",
  summary: "Undo a pending answer before it is sent",
  description: "Owner-only endpoint that removes a pending answer before its sendAt deadline. Returns undone, already_answered, or nothing_pending.",
  tags: ["work-groups"],
  access: { auth: "bearer", allowedIdentities: ["owner"] },
  cli: { exposeToAiCli: false },
})
  .input(UndoAnswerInputSchema)
  .output(UndoAnswerOutputSchema);

const checkAnswerProcedure = defineProcedure({
  method: "POST",
  path: "/work-groups/answer/check",
  summary: "Ask the AI to check whether a decision was already answered in its terminal",
  description: "Owner-only endpoint that sends a check request telling the AI to reply with --received if answered or --not-found otherwise.",
  tags: ["work-groups"],
  access: { auth: "bearer", allowedIdentities: ["owner"] },
  cli: { exposeToAiCli: false },
})
  .input(CheckAnswerInputSchema)
  .output(CheckAnswerOutputSchema);

const listAsksProcedure = defineProcedure({
  method: "GET",
  path: "/work-groups/asks",
  summary: "List all unanswered lead and dispatch decide entries waiting for the owner",
  description: "Owner-only read-only endpoint returning waiting lead/dispatch asks sorted oldest first, server current time, and any unreadable inbox sources.",
  tags: ["work-groups"],
  access: { auth: "bearer", allowedIdentities: ["owner"] },
  cli: { exposeToAiCli: false },
})
  .output(ListAsksOutputSchema);

export const part = defineContractPart({
  contract: {
    workGroups: {
      answer: answerProcedure,
      undoAnswer: undoAnswerProcedure,
      checkAnswer: checkAnswerProcedure,
      listAsks: listAsksProcedure,
    },
  },
  commonSchemas: {
    AnswerWorkGroupInput: { schema: AnswerWorkGroupInputSchema },
    AnswerWorkGroupOutput: { schema: AnswerWorkGroupOutputSchema },
    UndoAnswerInput: { schema: UndoAnswerInputSchema },
    UndoAnswerOutput: { schema: UndoAnswerOutputSchema },
    CheckAnswerInput: { schema: CheckAnswerInputSchema },
    CheckAnswerOutput: { schema: CheckAnswerOutputSchema },
    ListAsksOutput: { schema: ListAsksOutputSchema },
  },
  cliAliases: { "workGroups.answer": [["work-group", "answer"]] },
  cliSummaryKeys: { "workGroups.answer": "work_group_answer.command_summary" },
  values: {
    AnswerWorkGroupInputSchema,
    AnswerWorkGroupOutputSchema,
    UndoAnswerInputSchema,
    UndoAnswerOutputSchema,
    CheckAnswerInputSchema,
    CheckAnswerOutputSchema,
    ListAsksOutputSchema,
  },
});

declare module "../api-definition/contract-part.ts" {
  interface ContractPartRegistry {
    readonly "work-groups/answer": typeof part;
  }
}
