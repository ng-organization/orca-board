/**
 * 中文问题作答界面文案（按功能模块拆分的 questions 词典）。
 * 键名统一以 `questions.` 开头，使用 `lower_snake_case`。
 */
export const zhCnQuestions = {
  "questions.refresh_button": "刷新",
  "questions.raw_text": "{text}",
  "questions.approval_region_aria": "待批准操作",
  "questions.approval_default_prompt": "等你批准执行 {toolName}",
  "questions.approval_allow_once": "允许这一次",
  "questions.approval_allow_suggestion": "允许并应用：{label}（{scope}）",
  "questions.approval_readonly_suggestion": "{label}（{scope}）",
  "questions.approval_scope_session": "仅本次会话",
  "questions.approval_scope_local": "本机设置",
  "questions.approval_deny_button": "拒绝",
  "questions.approval_manual_notice":
    "这个 AI 不是用 orca run 起的，请回终端答",
  "questions.decision_approved": "已批准：",
  "questions.decision_denied": "已拒绝：",
  "questions.submitting": "提交中…",
  "questions.ask_region_aria": "待回答问题",
  "questions.ask_progress": "第 {current} 题 / 共 {total} 题",
  "questions.ask_multi_hint": "可多选",
  "questions.ask_recommended_badge": "推荐",
  "questions.ask_other_label": "其他",
  "questions.ask_other_placeholder": "输入其他回答…",
  "questions.ask_other_input_aria": "其他回答",
  "questions.ask_prev_button": "上一题",
  "questions.ask_next_button": "下一题",
  "questions.ask_submit_button": "提交",
  "questions.observed_options_readonly_label": "识别到的选项（只读）",
  "questions.login_agent_notice":
    "这个 AI 正在等登录，请回到电脑 {machine} 的终端完成登录。看板不会代输密码，也不转发登录链接。",
  "questions.login_agent_notice_unknown_machine":
    "这个 AI 正在等登录，请回到对应电脑的终端完成登录。看板不会代输密码，也不转发登录链接。",
  "questions.login_machine_notice":
    "电脑 {machine} 需要重新登录，请直接去对应电脑完成登录。看板不会代输密码，也不转发登录链接。",
  "questions.login_machine_notice_unknown_machine":
    "对应电脑需要重新登录，请直接去对应电脑完成登录。看板不会代输密码，也不转发登录链接。",
  "questions.feedback_already_answered": "这个问题已在别处回答，已为你刷新列表。",
  "questions.feedback_withdrawn":
    "这个问题已被撤回或已在终端处理，已为你刷新列表。",
  "questions.error_not_answerable":
    "这个问题不支持在看板直接回答，请回对应终端或电脑处理。",
  "questions.error_board_device_required":
    "交答案仅认已配对设备的看板凭证，请使用 orca open 重新打开看板。",
  "questions.error_invalid_answer":
    "提交的答案不完整或与题目选项不匹配，请检查后重试。",
  "questions.error_observed_free_text":
    "手动起的 AI 仅支持点选已有选项，不支持附带自由文字，请回终端处理。",
  "questions.mismatch_prompt_not_on_screen":
    "终端画面上已找不到这个问题，可能已在终端处理，未发送任何按键。",
  "questions.mismatch_question":
    "终端画面上的问题与当前卡片不一致，未发送任何按键。",
  "questions.mismatch_command":
    "终端画面上的待批准命令与当前卡片不一致，未发送任何按键。",
  "questions.mismatch_option_missing":
    "终端画面上找不到所选选项，画面与当前卡片对不上，未发送任何按键。",
  "questions.mismatch_option_order":
    "终端画面上的选项顺序与当前卡片对不上，未发送任何按键。",
  "questions.mismatch_approval_options":
    "终端画面上的批准选项与预期对不上，未发送任何按键。",
  "questions.mismatch_cursor":
    "终端画面上找不到当前光标位置，核对未通过，未发送任何按键。",
  "questions.mismatch_screen_read_failed":
    "无法读取终端画面完成核对，未发送任何按键。",
  "questions.mismatch_post_key_send_failed":
    "按键发送过程中出错，按键可能已部分发出，无法确认终端结果，请打开终端画面核对。",
  "questions.mismatch_post_key_screen_read_failed":
    "按键已发出，但复读终端画面失败，无法确认终端结果，请打开终端画面核对。",
  "questions.mismatch_unchanged_after_keys":
    "按键已发出，但终端画面未变化，无法确认结果，请打开终端画面核对。",
  "questions.error_submit_internal":
    "提交回答失败，内部发生未预期错误。",
  "questions.error_submit_internal_with_id":
    "提交回答失败，请稍后重试（错误编号 {errorId}）。",
  "questions.error_stale_dismiss": "知道了",
  "questions.askpass_title": "输入密码批准命令",
  "questions.askpass_announcement": "有命令等你输入密码批准：{reason}",
  "questions.askpass_seconds_left": "剩余 {seconds} 秒",
  "questions.askpass_waiting_behind": "后面还有 {count} 个",
  "questions.askpass_command_label": "完整命令",
  "questions.askpass_cwd_label": "工作目录",
  "questions.askpass_reason_label": "用途",
  "questions.askpass_terminal_label": "终端",
  "questions.askpass_prompt": "程序提示：{prompt}",
  "questions.askpass_password_label": "密码",
  "questions.askpass_approve_button": "批准执行",
  "questions.askpass_reject_button": "拒绝",
  "questions.askpass_approved": "已批准",
  "questions.askpass_rejected": "已拒绝",
  "questions.askpass_wrong_password": "上次输入的密码不对，请重新输入。",
  "questions.askpass_expired": "这个请求已过期，不能再批准。",
  "questions.askpass_cancelled": "这个请求已取消，命令已停止等待密码。",
  "questions.askpass_already_rejected": "这个请求已拒绝过，不能再处理。",
  "questions.askpass_already_approved": "这个请求已批准过，不能再处理。",
  "questions.askpass_gone": "找不到这个请求，可能已处理完。",
  "questions.askpass_invalid_password":
    "密码过长或含有换行等不支持的字符，请重新输入。",
  "questions.askpass_unconfirmed":
    "连接断开，不确定有没有送到，请等卡片更新。",
} as const;
