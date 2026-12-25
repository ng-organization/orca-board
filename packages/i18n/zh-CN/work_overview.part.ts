import type {} from "../src/message-parts.ts";

/** 看板「进度总览」页的界面文字。 */
export const part = {
  "work_overview.title": "进度总览",
  "work_overview.loading": "正在读取进度…",
  "work_overview.load_failed": "进度查不到",
  "work_overview.retry": "重试",
  "work_overview.jump_label": "跳到",
  "work_overview.waiting": "等你定",
  "work_overview.in_progress": "在做",
  "work_overview.queued": "排队中",
  "work_overview.just_merged": "最近完成",
  "work_overview.waiting_empty": "暂无等你定的事",
  "work_overview.in_progress_empty": "暂无在做的工单",
  "work_overview.queued_empty": "暂无排队中的工单",
  "work_overview.just_merged_empty": "最近 24 小时暂无合入的工单",
  "work_overview.show_more": { other: "再显示 {count} 张" },

  "work_overview.count": "{count}",
  "work_overview.at_least": "至少 {value}",

  "work_overview.issue_number": "#{number}",
  "work_overview.verbatim": "{text}",
  "work_overview.agent_waits": "{name} 在等你",
  "work_overview.something_waits": "有一件事等你定",
  "work_overview.review_hint": "做完了，等你看过再关",
  "work_overview.kind_answer": "要回答",
  "work_overview.kind_approval": "要批准",
  "work_overview.kind_login": "要登录",
  "work_overview.kind_act": "要操作",
  "work_overview.kind_unrecorded": "没记答复",
  "work_overview.kind_review": "要核对",
  "work_overview.before_update_summary": "升级前留下 {count} 件，是否已回答查不到",
  "work_overview.waited": "等你 {duration}",
  "work_overview.duration_unknown": "时长查不到",
  "work_overview.merged_time_unknown": "合入时间查不到",

  "work_overview.stage_breakdown": "拆单",
  "work_overview.stage_write_tests": "写测试",
  "work_overview.stage_coding": "写代码",
  "work_overview.stage_awaiting_review": "等审查",
  "work_overview.stage_reviewing": "审查",
  "work_overview.stage_awaiting_judge": "等验收",
  "work_overview.stage_judging": "验收",
  "work_overview.stage_awaiting_merge": "等合并",
  "work_overview.stage_merging": "合并中",
  "work_overview.stage_ejected": "被踢出",
  "work_overview.stage_pr_closed": "PR 已关闭",

  "work_overview.split_summary": "拆成 {total} 张，在做 {started} 张",
  "work_overview.expand_children": "展开 #{number} 的小单",
  "work_overview.collapse_children": "收起 #{number} 的小单",
  "work_overview.waits_for_issue": "等同组的 #{number} 做完",
  "work_overview.waits_for_unknown": "在等什么查不到",

  "work_overview.unavailable": "查不到 · {reasons}",
  "work_overview.reason_github": "GitHub 连不上",
  "work_overview.reason_journal": "流水账读不出来",
  "work_overview.reason_inbox": "收件箱读不出来",
  "work_overview.reason_terminals": "终端状态没连上",
  "work_overview.unrecorded": { other: "可能不全 · 有 {count} 笔没记上" },
  "work_overview.gap_other": "{reason}，这里可能不全",
  "work_overview.gap_waiting_github": "{reason}，等你核对的单查不到，这里可能不全",
  "work_overview.gap_waiting_inbox": "{reason}，报上来等你定的查不到，这里可能不全",
  "work_overview.gap_waiting_terminals": "{reason}，在对话里等你的查不到，这里可能不全",
  "work_overview.gap_parent_github": "{reason}，哪些是同一张大单可能认不全",
  "work_overview.gap_in_progress_terminals": "排队的情况查不到，这里可能不全",
  "work_overview.gap_in_progress_journal": "最近完成的情况查不到，这里可能不全",
  "work_overview.gap_queued_journal": "在做的情况查不到，这里可能不全",
  "work_overview.gap_queued_terminals": "有的设备没连上，它们排着的单查不到，这里可能不全",
  "work_overview.gap_just_merged_journal": "流水账有一部分读不出来，这里可能不全",
} as const;

declare module "../src/message-parts.ts" {
  interface ZhCnMessageParts {
    readonly work_overview: typeof part;
  }
}
