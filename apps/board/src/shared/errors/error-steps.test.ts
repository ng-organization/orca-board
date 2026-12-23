import { expect, it } from "vitest";
import { formatErrorStepLabel } from "./error-steps.ts";

const HAN_RE = /\p{Script=Han}/u;

it("maps known server error steps to localized step labels in both zh-CN and en", () => {
  expect(formatErrorStepLabel("zh-CN", "conversations.get")).toBe("读取对话失败");
  expect(formatErrorStepLabel("zh-CN", "agents.sendMessage")).toBe("发送消息失败");
  expect(formatErrorStepLabel("zh-CN", "agents.uploadImage")).toBe("上传图片失败");
  expect(formatErrorStepLabel("zh-CN", "board.listRecentErrors")).toBe("读取出错记录失败");

  expect(formatErrorStepLabel("en", "conversations.get")).toBe("Failed to load conversation");
  expect(formatErrorStepLabel("en", "agents.sendMessage")).toBe("Failed to send message");
  expect(HAN_RE.test(formatErrorStepLabel("en", "conversations.get"))).toBe(false);
});

it("falls back to generic request failure label for unknown or missing steps", () => {
  expect(formatErrorStepLabel("zh-CN", "unknown.customStep")).toBe("处理请求失败");
  expect(formatErrorStepLabel("zh-CN", null)).toBe("处理请求失败");
  expect(formatErrorStepLabel("en", "unknown.customStep")).toBe("Failed to handle request");
  expect(formatErrorStepLabel("en", null)).toBe("Failed to handle request");
});

it("#1648 标题：没换上新 orca 命令这条说清是哪一步", () => {
  expect(formatErrorStepLabel("zh-CN", "workGroups.refreshRoleCli")).toBe("更新 AI 的 orca 命令失败");
  const en = formatErrorStepLabel("en", "workGroups.refreshRoleCli");
  expect(en).toMatch(/^Failed to update .*orca command/u);
  expect(HAN_RE.test(en)).toBe(false);
});
