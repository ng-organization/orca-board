// 包装函数自己兜底：换号工具会丢掉命令的第一个词，这个词又不是它会起的程序时抛错，调用处漏查也丢不掉。
import { describe, expect, it } from "vitest";
import { wrapCommandWithAccountBinding, type AccountBindingEntry } from "../index.ts";

const wrap = (adapter: AccountBindingEntry["adapter"], innerCommand: string): readonly string[] => wrapCommandWithAccountBinding({
  bindings: [{ machineId: "m1", accountAlias: "acct-alpha", adapter, accountRef: "7", ...(adapter === "custom" ? { command: "acct-run" } : {}) }],
  machineId: "m1", accountAlias: "acct-alpha", innerCommand, innerArgs: ["models"],
}).argv;

describe("换号包装不悄悄丢命令", () => {
  it.each([
    { adapter: "agy_swap", runs: "agy" }, { adapter: "cswap", runs: "claude" },
  ] as const)("$adapter 的第一个词换成别的程序就抛错", ({ adapter, runs }) => {
    expect(() => wrap(adapter, "/opt/orca-wrong/my-tool")).toThrow(
      new RegExp(`"my-tool".*"acct-alpha".*${adapter}.*"${runs}".*adapter = "custom"`, "u"),
    );
    expect(() => wrap(adapter, "/opt/orca-wrong/my-tool")).not.toThrow(/orca-wrong/u);
    expect(wrap(adapter, `/opt/x/${runs}`)).toContain("models");
  });

  it("custom 原样接在 -- 后面", () => {
    expect(wrap("custom", "my-tool")).toEqual(["acct-run", "--", "my-tool", "models"]);
  });
});
