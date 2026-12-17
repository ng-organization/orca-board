import { defineTranslation } from "../src/types.ts";
import type { zhCnConversation } from "../zh-CN/conversation.ts";

export const enConversation = defineTranslation<typeof zhCnConversation>()({
  "conversation.loading": "Loading conversation…",
  "conversation.empty_title": "No conversation yet",
  "conversation.empty_body":
    "This AI just started and has not spoken yet. Messages will appear here live.",
  "conversation.agent_exited_notice": "This AI has exited",
  "conversation.load_older": "Load earlier messages",
  "conversation.loading_older": "Loading earlier messages…",
  "conversation.jump_to_latest": "New messages",
  "conversation.quote_selection": "Quote",
  "conversation.quote_selection_aria": "Quote selection",
  "conversation.view_terminal_screen": "Terminal screen",
  "conversation.menu_terminal_screen": "Terminal screen",
  "conversation.back_to_chat": "Back to conversation",
  "conversation.previous_sessions": "Previous conversations",
  "conversation.header_meta_separator": "·",
  "conversation.more_actions_aria": "More actions",
  "conversation.rename_title": "Rename",
  "conversation.rename_clear_aria": "Clear name",
  "conversation.rename_empty_hint": "Leave empty to restore default name",
  "conversation.rename_cancel": "Cancel",
  "conversation.rename_save": "Save",
  "conversation.sessions_title": "Sessions for this AI",
  "conversation.sessions_loading": "Loading sessions…",
  "conversation.sessions_empty": "No recorded sessions",
  "conversation.session_item_label": "Session #{order}",
  "conversation.session_current_badge": "Current",
  "conversation.viewing_previous_banner":
    "Viewing a previous session (read-only)",
  "conversation.back_to_current_session": "Back to current session",
  "conversation.fallback_unreadable":
    "Conversation format could not be parsed; showing read-only terminal screen.",
  "conversation.fallback_unsupported":
    "Conversation parsing is not supported for this AI; showing read-only terminal screen.",
  "conversation.fallback_unavailable":
    "Conversation file is unavailable; showing read-only terminal screen.",
  "conversation.role_owner": "You",
  "conversation.role_assistant": "AI",
  "conversation.raw_text": "{text}",
  "conversation.owner_image_count": {
    one: "{count} image attached",
    other: "{count} images attached",
  },
  "conversation.loaded_skill": "Loaded skill {skill}",
  "conversation.delivery_delivered": "Delivered",
  "conversation.delivery_read": "Read",
  "conversation.delivery_queued": "Queued",
  "conversation.thinking_toggle": "Thinking",
  "conversation.trace_join_separator": ", ",
  "conversation.trace_pair": "{left}{sep}{right}",
  "conversation.trace_ran_commands": {
    one: "Ran {count} command",
    other: "Ran {count} commands",
  },
  "conversation.trace_read_files": {
    one: "Read {count} file",
    other: "Read {count} files",
  },
  "conversation.trace_searched": {
    one: "Searched {count} time",
    other: "Searched {count} times",
  },
  "conversation.trace_listed_dirs": {
    one: "Listed {count} directory",
    other: "Listed {count} directories",
  },
  "conversation.trace_other_tools": {
    one: "Called {count} tool",
    other: "Called {count} tools",
  },
  "conversation.trace_single_tool_with_summary": "{name} · {summary}",
  "conversation.tool_status_running": "Running",
  "conversation.tool_status_succeeded": "Done",
  "conversation.tool_status_failed": "Failed",
  "conversation.tool_output_label": "Output",
  "conversation.tool_output_bytes": "{size}",
  "conversation.truncated_badge": "Truncated",
  "conversation.load_full_content": "Load full content",
  "conversation.load_more_content": "Load more",
  "conversation.loading_full_content": "Loading…",
  "conversation.diff_single_label": "Edited",
  "conversation.diff_multi_files": {
    one: "Edited {count} file",
    other: "Edited {count} files",
  },
  "conversation.diff_added_count": "+{count}",
  "conversation.diff_removed_count": "-{count}",
  "conversation.diff_path": "{path}",
  "conversation.diff_line_number": "{line}",
  "conversation.live_running_command": "Running command",
  "conversation.live_reading_file": "Reading file",
  "conversation.live_searching": "Searching",
  "conversation.live_listing_dir": "Listing directory",
  "conversation.live_editing_file": "Editing file",
  "conversation.live_processing": "Processing",
  "conversation.live_duration_seconds": { other: "{count}s" },
  "conversation.divider_compacted": "Earlier conversation compacted",
  "conversation.divider_session_switched": "Switched to a new session",
  "conversation.view_previous_session": "View previous session",
  "conversation.unreadable_notice": {
    one: "{count} unreadable segment; view in terminal",
    other: "{count} unreadable segments; view in terminal",
  },
  "conversation.composer_placeholder": "Message {name}…",
  "conversation.composer_aria": "Message to send to {name}",
  "conversation.composer_working_hint":
    "AI is processing; your message will be sent directly to its terminal.",
  "conversation.composer_send": "Send",
  "conversation.composer_sending": "Sending…",
  "conversation.composer_retry_send": "Retry send",
  "conversation.composer_retry_upload": "Retry upload",
  "conversation.composer_retry_image_aria": "Retry uploading image {name}",
  "conversation.composer_add_image": "Add image",
  "conversation.composer_add_image_aria": "Choose images to attach",
  "conversation.composer_remove_image_aria": "Remove image {name}",
  "conversation.composer_queued_aria": "Queued messages",
  "conversation.composer_quotes_aria": "Quoted messages",
  "conversation.composer_remove_quote_aria": "Remove quote",
  "conversation.composer_image_uploading": "Uploading…",
  "conversation.composer_image_failed": "Upload failed",
  "conversation.composer_image_alt": "Image attachment: {name}",
  "conversation.composer_picker_loading": "Loading…",
  "conversation.composer_picker_retry": "Retry",
  "conversation.slash_command_name": "/{name}",
  "conversation.slash_picker_listbox_aria": "Slash commands",
  "conversation.slash_picker_empty": "No matching commands",
  "conversation.slash_picker_refresh": "Refresh",
  "conversation.slash_picker_builtin_badge": "Built-in",
  "conversation.file_picker_listbox_aria": "Repository files",
  "conversation.file_picker_empty": "No matching files",
  "conversation.file_picker_not_in_git_repo":
    "Current directory is not inside a git repository",
  "conversation.lock_waiting_approval":
    "AI is waiting for your approval, so input is locked to avoid accidental confirmation. Handle it above or directly in the terminal.",
  "conversation.lock_waiting_answer":
    "AI is waiting for your answer, so input is locked. Answer it above or directly in the terminal.",
  "conversation.lock_waiting_login":
    "AI is waiting for login, so input is locked. Complete login in the terminal.",
  "conversation.lock_unreported":
    "This AI's status is unknown, so input is locked to avoid accidental confirmation. Send in the terminal or restart the AI to restore status reporting.",
  "conversation.lock_error":
    "This AI has errored or exited and cannot receive messages.",
  "conversation.lock_unreachable":
    "The machine running this AI is unreachable right now.",
  "conversation.lock_previous_session":
    "Viewing a previous session. Switch back to the current session to send messages.",
  "conversation.stop_button": "Stop",
  "conversation.stop_confirm_title": "Stop {name}?",
  "conversation.stop_confirm_hint": "Keeps process",
  "conversation.stop_confirm_body":
    "This sends the stop key to the terminal without killing the process.",
  "conversation.stop_confirm_action": "Confirm stop",
  "conversation.stop_cancel_action": "Cancel",
  "conversation.stop_stopping": "Stopping…",
  "conversation.stop_outcome_interrupted": "Stop key sent",
  "conversation.stop_outcome_already_idle": "This AI has already stopped",
  "conversation.stop_outcome_timed_out":
    "Stop key sent; timed out waiting for AI to settle.",
  "conversation.terminal_readonly_badge": "Read-only screen",
  "conversation.terminal_dimensions": "{cols} × {rows}",
  "conversation.terminal_loading": "Loading terminal screen…",
  "conversation.terminal_reconnecting": "Disconnected, reconnecting…",
  "conversation.terminal_exited": "This terminal has exited",
  "conversation.error_terminal_not_ready":
    "Terminal is still starting up; retry sending shortly.",
  "conversation.error_status_not_sendable":
    "AI status changed and cannot accept messages or images right now.",
  "conversation.error_agent_not_running":
    "This AI is no longer running and cannot be stopped.",
  "conversation.error_image_too_large": "Each image must be 8 MiB or smaller",
  "conversation.error_image_type":
    "Only PNG, JPEG, WebP, or GIF images are supported",
  "conversation.error_image_expired":
    "Attached image expired; remove and re-attach it.",
  "conversation.error_machine_unreachable":
    "Target machine is unreachable right now; retry later.",
  "conversation.error_not_found":
    "Requested item was not found; it may have changed or exited.",
});
