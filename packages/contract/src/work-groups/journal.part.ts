import { defineContractPart } from "../api-definition/contract-part.ts";
import { defineProcedure } from "../api-definition/procedure.ts";
import {
  JOURNAL_ENTRY_KINDS,
  JOURNAL_NOTE_KINDS,
  JOURNAL_NOTE_MAX_LENGTH,
  JOURNAL_NO_COMMIT,
  JOURNAL_STAGES,
  JOURNAL_STEPS,
  JOURNAL_VERDICT_KINDS,
  JournalEntrySchema,
  JournalProgressSchema,
  ListJournalByIssueInputSchema,
  ListJournalByIssueOutputSchema,
  ListJournalByTimeInputSchema,
  ListJournalByTimeOutputSchema,
  ListOpenJournalInputSchema,
  ListOpenJournalOutputSchema,
  NoteJournalInputSchema,
  NoteJournalOutputSchema,
  OpenJournalIssueSchema,
  groupDisbandedJournalId,
  groupStartedJournalId,
  handedOverJournalId,
  isJournalVerdictKind,
  isValidJournalId,
  issueSwitchedJournalId,
  journalVerdictStep,
  leadRelaunchedJournalId,
  mergeEjectedJournalId,
  mergeRequestedJournalId,
  mergeTimedOutJournalId,
  mergedJournalId,
  mistakeJournalId,
  parseRoleStartedJournalId,
  prClosedJournalId,
  reportLabelOnlyJournalId,
  reportedJournalId,
  reworkReasonJournalId,
  roleEndedJournalId,
  roleStartedJournalId,
  verdictJournalId,
} from "./journal-schemas.ts";

const JOURNAL_ROUTE = {
  tags: ["journal"],
  access: { auth: "bearer", allowedIdentities: ["owner", "role"] },
  scope: { owner: "all", role: "bound_work_group" },
  cli: { exposeToAiCli: true },
} as const;

const noteProcedure = defineProcedure({
  ...JOURNAL_ROUTE,
  method: "POST",
  path: "/journal/note",
  summary: "Record a rework reason, a mistake, or a verdict not reported to the group",
  description:
    "Appends one entry to the work journal. The time, role, and source are filled in by the backend and are not accepted as input. Resending the same requestId returns the stored entry with duplicate=true. Verdicts take the commit that was looked at (40 lowercase hex characters, or none) and optionally the terminal that reviewed. A role can only write to its own work group; the owner credential must name the group. Returns 503 BACKEND_UNAVAILABLE when the entry could not be stored.",
})
  .input(NoteJournalInputSchema)
  .output(NoteJournalOutputSchema);

const listByIssueProcedure = defineProcedure({
  ...JOURNAL_ROUTE,
  method: "GET",
  path: "/journal/by-issue",
  summary: "List what happened to one issue and which stage it is at",
  description:
    "Returns the journal entries of one issue in a project, ordered by when they happened, with its progress. A role only sees entries of its own work group; the progress of an issue that group has an entry of counts the entries of every group, without the terminals of the others, and is empty for any other issue. unrecordedCount is the number of entries still waiting to be written.",
})
  .input(ListJournalByIssueInputSchema)
  .output(ListJournalByIssueOutputSchema);

const listByTimeProcedure = defineProcedure({
  ...JOURNAL_ROUTE,
  method: "GET",
  path: "/journal/by-time",
  summary: "List what happened within a period",
  description:
    "Returns the journal entries that happened from `from` to `to`, both included, ordered by when they happened. Entries whose time is unknown count by when they were recorded; their occurredAt is still null. A role only sees entries of its own work group.",
})
  .input(ListJournalByTimeInputSchema)
  .output(ListJournalByTimeOutputSchema);

const listOpenProcedure = defineProcedure({
  ...JOURNAL_ROUTE,
  method: "GET",
  path: "/journal/open",
  summary: "List unfinished issues and which stage each is at",
  description:
    "Returns every issue that was started and is not done yet, with its progress. An issue is done once merged, once the lead reported it done, or once every work group that worked on it has been disbanded. A role only sees issues its own work group has an entry of; their progress counts the entries of every group, without the terminals of the others.",
})
  .input(ListOpenJournalInputSchema)
  .output(ListOpenJournalOutputSchema);

export const part = defineContractPart({
  contract: {
    journal: {
      note: noteProcedure,
      listByIssue: listByIssueProcedure,
      listByTime: listByTimeProcedure,
      listOpen: listOpenProcedure,
    },
  },
  commonSchemas: {
    JournalEntry: { schema: JournalEntrySchema },
    JournalProgress: { schema: JournalProgressSchema },
    OpenJournalIssue: { schema: OpenJournalIssueSchema },
  },
  cliSummaryKeys: {
    "journal.note": "journal.command_note_summary",
    "journal.listByIssue": "journal.command_list_by_issue_summary",
    "journal.listByTime": "journal.command_list_by_time_summary",
    "journal.listOpen": "journal.command_list_open_summary",
  },
  values: {
    JOURNAL_ENTRY_KINDS,
    JOURNAL_NOTE_KINDS,
    JOURNAL_NOTE_MAX_LENGTH,
    JOURNAL_NO_COMMIT,
    JOURNAL_STAGES,
    JOURNAL_STEPS,
    JOURNAL_VERDICT_KINDS,
    JournalEntrySchema,
    JournalProgressSchema,
    groupDisbandedJournalId,
    groupStartedJournalId,
    handedOverJournalId,
    isJournalVerdictKind,
    isValidJournalId,
    issueSwitchedJournalId,
    journalVerdictStep,
    leadRelaunchedJournalId,
    mergeEjectedJournalId,
    mergeRequestedJournalId,
    mergeTimedOutJournalId,
    mergedJournalId,
    mistakeJournalId,
    parseRoleStartedJournalId,
    prClosedJournalId,
    reportLabelOnlyJournalId,
    reportedJournalId,
    reworkReasonJournalId,
    roleEndedJournalId,
    roleStartedJournalId,
    verdictJournalId,
  },
});

declare module "../api-definition/contract-part.ts" {
  interface ContractPartRegistry {
    readonly "work-groups/journal": typeof part;
  }
}
