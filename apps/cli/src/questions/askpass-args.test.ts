import { expect, it } from "vitest";
import { createI18nCliTranslator } from "../shared/messages.ts";
import { parseReasonedCommand } from "./askpass-args.ts";
import { formatAskpassHelp } from "./askpass-command.ts";
import { AskpassError, buildAskpassFailure } from "./askpass-failure.ts";
import { formatSudoHelp } from "./sudo-command.ts";

function failureKind(args: readonly string[]): string {
  try {
    parseReasonedCommand(args);
  } catch (err: unknown) {
    if (err instanceof AskpassError) return err.kind;
    throw err;
  }
  return "accepted";
}

it("第一个 -- 后面的内容原样保留，包括跟选项同名的参数", () => {
  expect(parseReasonedCommand(["--reason", "修 服务", "--", "cmd", "--reason", "", "--", "-k"])).toEqual({
    reason: "修 服务", argv: ["cmd", "--reason", "", "--", "-k"],
  });
});

it("用途按字数算：500 个占两个编码单位的字可用，501 个超长", () => {
  expect(failureKind(["--reason", "𠮷".repeat(500), "--", "cmd"])).toBe("accepted");
  expect(failureKind(["--reason", "𠮷".repeat(501), "--", "cmd"])).toBe("reason_too_long");
});

it("只有空白的用途、漏写用途的值、空命令、-- 前面的多余内容都分别报错", () => {
  expect([
    ["--reason", " \n", "--", "cmd"], ["--reason", "--", "cmd"], ["--reason", "用途", "--", ""], ["--reason", "用途", "cmd", "--", "cmd"],
  ].map(failureKind)).toEqual(["missing_reason", "missing_reason", "missing_command", "unknown_option"]);
});

it("机器能分辨的 reason 跟具体原因一起给出，后台没开和中途断开归为同一类", () => {
  const reasons = (["not_running", "connection_lost", "backend_refused", "rejected"] as const).map((kind) => {
    const result = buildAskpassFailure(new AskpassError(kind, { code: "BUSY" }));
    return result.ok ? null : result.failure.envelope.error.params;
  });
  expect(reasons).toEqual([
    { code: "BUSY", reason: "backend_unavailable" }, { code: "BUSY", reason: "backend_unavailable" },
    { code: "BUSY", reason: "backend_refused" }, { code: "BUSY", reason: "rejected" },
  ]);
});

it("两条命令的帮助写明用法，中英文都有", () => {
  expect(formatSudoHelp("1.0.0")).toContain("orca sudo --reason <text> -- <command> [args...]");
  expect(formatSudoHelp("1.0.0")).toContain("密码在看板上批准");
  expect(formatAskpassHelp("1.0.0", createI18nCliTranslator("en"))).toMatch(/ssh-add\|ssh-keygen[^\p{Script=Han}]+$/u);
});
