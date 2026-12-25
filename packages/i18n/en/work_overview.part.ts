import { defineTranslation } from "../src/types.ts";
import type {} from "../src/message-parts.ts";
import type { part as zhCnPart } from "../zh-CN/work_overview.part.ts";

export const part = defineTranslation<typeof zhCnPart>()({
  "work_overview.title": "Work overview",
  "work_overview.loading": "Loading progress…",
  "work_overview.load_failed": "Progress unavailable",
  "work_overview.retry": "Retry",
  "work_overview.jump_label": "Jump to",
  "work_overview.waiting": "Waiting on you",
  "work_overview.in_progress": "In progress",
  "work_overview.queued": "Queued",
  "work_overview.just_merged": "Recently completed",
  "work_overview.waiting_empty": "No items waiting on you",
  "work_overview.in_progress_empty": "No issues in progress",
  "work_overview.queued_empty": "No issues queued",
  "work_overview.just_merged_empty": "No issues merged in the last 24 hours",
  "work_overview.show_more": { other: "Show {count} more" },

  "work_overview.count": "{count}",
  "work_overview.at_least": "At least {value}",

  "work_overview.issue_number": "#{number}",
  "work_overview.verbatim": "{text}",
  "work_overview.agent_waits": "{name} is waiting for you",
  "work_overview.something_waits": "Something needs your decision",
  "work_overview.review_hint": "Finished; close it after you have checked it",
  "work_overview.kind_answer": "Answer",
  "work_overview.kind_approval": "Approval",
  "work_overview.kind_login": "Login",
  "work_overview.kind_act": "Action",
  "work_overview.kind_unrecorded": "No answer recorded",
  "work_overview.kind_review": "Check",
  "work_overview.before_update_summary": "{count} from before the update, answer status unavailable",
  "work_overview.waited": "Waiting {duration}",
  "work_overview.duration_unknown": "Duration unavailable",
  "work_overview.merged_time_unknown": "Merge time unavailable",

  "work_overview.stage_breakdown": "Breakdown",
  "work_overview.stage_write_tests": "Writing tests",
  "work_overview.stage_coding": "Coding",
  "work_overview.stage_awaiting_review": "Awaiting review",
  "work_overview.stage_reviewing": "Review",
  "work_overview.stage_awaiting_judge": "Awaiting verification",
  "work_overview.stage_judging": "Verification",
  "work_overview.stage_awaiting_merge": "Awaiting merge",
  "work_overview.stage_merging": "Merging",
  "work_overview.stage_ejected": "Ejected",
  "work_overview.stage_pr_closed": "PR closed",

  "work_overview.split_summary": "Split into {total}, {started} in progress",
  "work_overview.expand_children": "Expand sub-issues of #{number}",
  "work_overview.collapse_children": "Collapse sub-issues of #{number}",
  "work_overview.waits_for_issue": "Waiting for #{number} in the same work group",
  "work_overview.waits_for_unknown": "What it waits for is unavailable",

  "work_overview.unavailable": "Unavailable · {reasons}",
  "work_overview.reason_github": "GitHub cannot be reached",
  "work_overview.reason_journal": "The journal cannot be read",
  "work_overview.reason_inbox": "The inbox cannot be read",
  "work_overview.reason_terminals": "Terminal status is not connected",
  "work_overview.unrecorded": {
    one: "May be incomplete · {count} entry not recorded",
    other: "May be incomplete · {count} entries not recorded",
  },
  "work_overview.gap_other": "{reason}. This list may be incomplete",
  "work_overview.gap_waiting_github": "{reason}. Issues for you to check are unavailable, so this list may be incomplete",
  "work_overview.gap_waiting_inbox": "{reason}. Reports that need your decision are unavailable, so this list may be incomplete",
  "work_overview.gap_waiting_terminals": "{reason}. Conversations waiting for you are unavailable, so this list may be incomplete",
  "work_overview.gap_parent_github": "{reason}. Some sub-issues may not be grouped under their parent",
  "work_overview.gap_in_progress_terminals": "Queued issues are unavailable, so this list may be incomplete",
  "work_overview.gap_in_progress_journal": "Recently completed issues are unavailable, so this list may be incomplete",
  "work_overview.gap_queued_journal": "Issues in progress are unavailable, so this list may be incomplete",
  "work_overview.gap_queued_terminals": "Some devices are not connected and their queued issues are unavailable, so this list may be incomplete",
  "work_overview.gap_just_merged_journal": "Part of the journal cannot be read, so this list may be incomplete",
});

declare module "../src/message-parts.ts" {
  interface EnMessageParts {
    readonly work_overview: typeof part;
  }
}
