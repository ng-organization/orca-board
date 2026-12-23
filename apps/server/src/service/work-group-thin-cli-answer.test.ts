// 瘦命令行上报参数的拼法：直接在内存里跑脚本那一段，不起子进程。整条命令的说法和退出码由起进程的测试管。
import { runInNewContext } from "node:vm";
import { parseJson } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CLI_ANSWER_SECTION } from "./work-group-thin-cli-answer.ts";

function decisionFields(flags: Readonly<Record<string, readonly string[]>>): unknown {
  const context = {
    flags: new Map(Object.entries(flags)),
    fail: (message: string) => { throw new Error(message); },
    nonBlankSingle: (map: ReadonlyMap<string, readonly string[]>, flag: string) => map.get(flag)?.[0],
  };
  const json: unknown = runInNewContext(`${CLI_ANSWER_SECTION}\nJSON.stringify(decisionFields(flags, ["A", "B", "C"]))`, context);
  return parseJson(String(json), z.unknown());
}

describe("orca report decide 多出来的参数", () => {
  it("没写就不带", () => {
    expect(decisionFields({})).toEqual({});
  });

  it("写了的选项照写，没写的是 null，none 是三样都没有", () => {
    expect(decisionFields({ "option-effect": ["1:money,out", "3:none"] })).toEqual({
      optionEffects: [
        { costsMoney: true, sendsOut: true, irreversible: false },
        null,
        { costsMoney: false, sendsOut: false, irreversible: false },
      ],
    });
  });

  it.each([
    ["序号超出", ["4:money"], "only 3"],
    ["同一个写两遍", ["1:money", "1:out"], "twice for option 1"],
    ["不认识的词", ["1:free"], "Unknown effect"],
    ["none 混着别的", ["1:none,money"], "none together"],
    ["没有序号", ["money"], "Invalid --option-effect"],
  ])("%s：当场拒绝", (label, raw, reason) => {
    expect(() => decisionFields({ "option-effect": raw }), label).toThrow(reason);
  });

  it("要人动手得写步骤，步骤和设备只跟它一起", () => {
    expect(decisionFields({ needs: ["act"], step: ["Open it", "Tap it"], device: ["phone"] })).toEqual({ needs: "act", steps: ["Open it", "Tap it"], device: "phone" });
    expect(() => decisionFields({ needs: ["act"] })).toThrow("at least one --step");
    expect(() => decisionFields({ step: ["Open it"] })).toThrow("only allowed with --needs act");
  });
});
