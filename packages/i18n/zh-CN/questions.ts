/**
 * 中文问题作答界面文案（按功能模块拆分的 questions 词典）。
 * 键名统一以 `questions.` 开头，使用 `lower_snake_case`。
 */
export const zhCnQuestions = {
  "questions.refresh_button": "刷新",
  "questions.number_label": "第 {number} 题",
  "questions.kind_approval": "要批准",
  "questions.kind_ask_user": "要回答",
  "questions.kind_login": "要登录",
  "questions.source_terminal_only_badge": "回终端答",
  "questions.source_login_only_badge": "去电脑登录",
  "questions.worker_role_badge": "工人角色",
  "questions.agent_unknown": "未关联 AI",
  "questions.raw_text": "{text}",
  "questions.approval_tool_label": "工具：{toolName}",
  "questions.approval_command_label": "命令原文",
  "questions.approval_input_label": "调用参数",
  "questions.approval_allow_once": "允许这一次",
  "questions.approval_allow_suggestion": "允许并应用：{label}",
  "questions.approval_scope_session": "仅本次会话",
  "questions.approval_scope_local": "本机设置",
  "questions.approval_worker_scope_note":
    "工人角色的「以后都允许」仅在本次会话有效，不会写入设置文件。",
  "questions.approval_deny_reason_placeholder": "可选：填写拒绝理由或指示…",
  "questions.approval_deny_reason_aria": "填写拒绝理由",
  "questions.approval_deny_button": "拒绝",
  "questions.submitting": "提交中…",
  "questions.ask_item_index": "第 {index} 题",
  "questions.ask_multi_hint": "可多选",
  "questions.ask_single_hint": "单选",
  "questions.ask_recommended_badge": "推荐",
  "questions.ask_freetext_label": "自定义回答",
  "questions.ask_freetext_placeholder": "输入你的回答…",
  "questions.ask_submit_button": "提交回答",
  "questions.ask_batch_incomplete": {
    other: "还有 {count} 个问题未作答，需全部答完后一起提交。",
  },
  "questions.observed_notice":
    "这个 AI 未挂载单次钩子，请回到对应终端直接批准或回答。",
  "questions.observed_fallback_screen_label": "终端当前画面（只读）",
  "questions.observed_options_readonly_label": "识别到的选项（只读）",
  "questions.login_agent_notice":
    "这个 AI 正在等登录，请回到电脑 {machine} 的终端完成登录。看板不会代输密码，也不转发登录链接。",
  "questions.login_machine_notice":
    "电脑 {machine} 需要重新登录，请直接去对应电脑完成登录。看板不会代输密码，也不转发登录链接。",
  "questions.feedback_answered": "已提交答案",
  "questions.feedback_already_answered": "这个问题已在别处回答，已为你刷新列表。",
  "questions.feedback_withdrawn":
    "这个问题已被撤回或已在终端处理，已为你刷新列表。",
  "questions.error_not_answerable":
    "这个问题不支持在看板直接回答，请回对应终端或电脑处理。",
  "questions.error_board_device_required":
    "交答案仅认已配对设备的看板凭证，请使用 orca open 重新打开看板。",
  "questions.error_invalid_answer":
    "提交的答案不完整或与题目选项不匹配，请检查后重试。",
  "questions.error_stale_dismiss": "知道了",
} as const;
