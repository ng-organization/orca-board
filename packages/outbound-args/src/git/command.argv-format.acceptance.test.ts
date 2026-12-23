// #1360 验收预写，参数判断的格式校验：换掉校验库以后，不是「一串字符串」的参数照旧拒，不许当成放行或推送。
// 现在就过。少了这道校验，下面几种会被当成「没有子命令」或正常只读命令放行。
import { expect, it } from "vitest";
import { resolveGitCommand, resolveGitCommandSync } from "./command.ts";

/** 抛错和判成 deny 都算拒。 */
async function verdictOf(resolve: (args: readonly string[]) => unknown, args: unknown): Promise<string> {
  try {
    const decision: unknown = await Reflect.apply(resolve, undefined, [args]);
    return JSON.stringify(decision).includes('"kind":"deny"') ? "拒：deny" : JSON.stringify(decision);
  } catch (err: unknown) {
    return `拒：${String(err)}`;
  }
}

it("第 6 条：参数里混进不是字符串的东西，或者整个不是数组，同步和异步两个入口都拒", async () => {
  for (const args of [
    [undefined, "push", "origin", "main"],
    ["-C", 3, "status"],
    { length: 0 },
    { length: 1, 0: undefined },
  ]) {
    expect(await verdictOf(resolveGitCommandSync, args), `同步：${JSON.stringify(args)}`).toMatch(/^拒：/u);
    expect(await verdictOf(resolveGitCommand, args), `异步：${JSON.stringify(args)}`).toMatch(/^拒：/u);
  }
  expect(await verdictOf(resolveGitCommandSync, ["status"]), "对照：正常参数照常放行").toContain("passthrough");
});
