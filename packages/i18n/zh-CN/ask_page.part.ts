import type {} from "../src/message-parts.ts";

export const part = {
  "ask_page.tab_answer": "要回答",
  "ask_page.tab_action": "要操作",
  "ask_page.waiting_duration": "等你 {v}",
  "ask_page.impact_unanswered": "不回答的影响：",
  "ask_page.impact_not_done": "不操作的影响：",
  "ask_page.mark_answered": "标为已回答",
  "ask_page.confirm_option": "确认：",
  "ask_page.mark_done": "标为已完成",
  "ask_page.report": "反馈异常",
  "ask_page.report_placeholder": "输入异常情况…",
  "ask_page.report_prefix": "异常：",
  "ask_page.sending_in": "{v} 秒后发送",
  "ask_page.undo": "撤回",
  "ask_page.question_updated": "问题已更新",
  "ask_page.question_updated_body": "{time} 的回答「{v}」未送出。请查看新问题后重新回答。",
  "ask_page.failed_body": "你的回答：「{v}」。这个 AI 已关闭，问题仍待回答。",
  "ask_page.no_liaison_body": "你的回答：「{v}」。当前没有可用的对接，问题仍待回答。",
  "ask_page.send_failed_body": "你的回答：「{v}」未送出，问题仍待回答。",
  "ask_page.machine_offline_body": "你的回答：「{v}」。对应电脑连不上，问题仍待回答。",
  "ask_page.unavailable_body": "你的回答：「{v}」。暂时读不到后台或终端，请稍后重试。",
  "ask_page.undo_failed": "撤回没成功，请重试。",
  "ask_page.check_failed": "核对请求没发出去，请重试。",
  "ask_page.forward_liaison": "转交对接",
  "ask_page.checking_conversation": "正在核对对话…",
  "ask_page.checking_conversation_body": "找到你的回答后，这个问题会移走；找不到时会在这里说明。",
  "ask_page.checking_not_found": "未在对话中找到你的回答，这个问题仍待回答。",
  "ask_page.approvals_elsewhere": "{count} 个 AI 等你批准",
  "ask_page.empty_title": "暂无等你定的事",
  "ask_page.empty_body": "新事项会显示在这里",
  "ask_page.unreadable_notice": "有 {count} 处问题列表读不出来，列表可能不全",
  "ask_page.risk_cost": "产生费用",
  "ask_page.risk_external": "对外发送",
  "ask_page.risk_irreversible": "无法恢复",
  "ask_page.risk_unknown": "影响未写清",
  "ask_page.device_phone": "手机",
  "ask_page.device_computer": "电脑",
  "ask_page.device_any": "手机或电脑",
  "ask_page.cancel": "取消",
  "ask_page.view_all": "查看全部 {n} 件",
  "ask_page.back_to_overview": "返回总览",
} as const;

declare module "../src/message-parts.ts" {
  interface ZhCnMessageParts {
    readonly ask_page: typeof part;
  }
}
