/**
 * 验收预写测试：小单 #319（307-2）gh 替身认出「往外写但不带文字」的命令。
 *
 * 工人要照着提供的东西（小单没写明名字，这里按现有只读表的叫法定）：
 * - 从 `@orca-board/outbound-args` 的公开入口导出 `GH_NO_TEXT_WRITE_SUBCOMMANDS`：
 *   `ReadonlySet<string>`，元素写成 `"<group>:<action>"`（如 `"run:rerun"`），
 *   与现有 `GH_SAFE_READ_SUBCOMMANDS` 同一格式；它就是「往外写但不带文字」的完整清单。
 * - `analyzeGhCommand` 对这类命令返回 `{ kind: "passthrough" }`（放行、不走文字检查）；
 *   这类命令上不认识的参数、指向绑定仓库以外的 `-R/--repo` 照旧返回 `{ kind: "deny" }`。
 *
 * 只调纯函数，不起子进程。经替身起进程、核对交给真 gh 的参数与退出码的部分在
 * tools/guard/outbound-github/outbound-github.no-text-writes.acceptance.e2e.test.ts。
 * 标准 3 里「PR 里列出清单和依据」、标准 4「pnpm run check 与 CI 全绿」由验收对着 PR 核对，不在这里测。
 */
import { expect, it } from "vitest";
import * as outboundArgs from "../../index.ts";
import { analyzeGhCommand } from "../../index.ts";

const BOUND_REPO = "fake-owner/fake-repo";

function noTextWriteSubcommands(): readonly string[] {
  const exported: unknown = Reflect.get(outboundArgs, "GH_NO_TEXT_WRITE_SUBCOMMANDS");
  if (!(exported instanceof Set)) {
    throw new Error("公开入口应导出 GH_NO_TEXT_WRITE_SUBCOMMANDS（ReadonlySet<string>），实际没有或不是 Set");
  }
  const raw: unknown[] = [...exported];
  const keys = raw.filter((key): key is string => typeof key === "string");
  expect(keys.length, "清单项都应是字符串").toBe(raw.length);
  for (const key of keys) {
    expect(/^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/u.test(key), `清单项格式应为 group:action：${key}`).toBe(true);
  }
  return keys;
}

function splitKey(key: string): readonly [string, string] {
  const [group, action] = key.split(":");
  return [group ?? "", action ?? ""];
}

it("标准1：gh run rerun / cancel 各种写法经判定放行（不拦、也不当带文字命令去查）", () => {
  const cases: ReadonlyArray<readonly string[]> = [
    ["run", "rerun", "123"],
    ["run", "rerun", "123", "--failed"],
    ["run", "rerun", "123", "--job", "456"],
    ["run", "cancel", "123"],
  ];
  for (const args of cases) {
    expect(
      analyzeGhCommand(args, { boundRepo: BOUND_REPO }),
      `应放行：gh ${args.join(" ")}`,
    ).toMatchObject({ kind: "passthrough" });
  }
});

it("标准1：-R/--repo 指向绑定仓库本身时 gh run rerun 照样放行", () => {
  const cases: ReadonlyArray<readonly string[]> = [
    ["run", "rerun", "123", "-R", BOUND_REPO],
    ["run", "rerun", "123", "--repo", BOUND_REPO],
    ["-R", BOUND_REPO, "run", "cancel", "123"],
  ];
  for (const args of cases) {
    expect(
      analyzeGhCommand(args, { boundRepo: BOUND_REPO }),
      `应放行：gh ${args.join(" ")}`,
    ).toMatchObject({ kind: "passthrough" });
  }
});

it("标准2：不认识的子命令照样拦（gh foo bar）", () => {
  expect(analyzeGhCommand(["foo", "bar"], { boundRepo: BOUND_REPO })).toMatchObject({ kind: "deny" });
});

it("标准2：gh run rerun 后加不认识的参数照样拦，且拦的理由点出这个参数", () => {
  for (const args of [
    ["run", "rerun", "123", "--bogus"],
    ["run", "rerun", "123", "--bogus=1"],
    ["run", "cancel", "123", "--bogus"],
  ]) {
    const decision = analyzeGhCommand(args, { boundRepo: BOUND_REPO });
    expect(decision, `应拦下：gh ${args.join(" ")}`).toMatchObject({ kind: "deny" });
    expect(JSON.stringify(decision), `拦的理由应点出不认识的参数：gh ${args.join(" ")}`).toContain("--bogus");
  }
});

it("标准2：-R/--repo 指向绑定仓库以外的仓库照样拦（gh run rerun 123 -R other/repo 等写法）", () => {
  for (const args of [
    ["run", "rerun", "123", "-R", "other/repo"],
    ["run", "rerun", "123", "--repo", "other/repo"],
    ["run", "rerun", "123", "--repo=other/repo"],
    ["-R", "other/repo", "run", "rerun", "123"],
    ["run", "cancel", "123", "-R", "other/repo"],
  ]) {
    const decision = analyzeGhCommand(args, { boundRepo: BOUND_REPO });
    expect(decision, `应拦下：gh ${args.join(" ")}`).toMatchObject({ kind: "deny" });
    expect(JSON.stringify(decision), `拦的理由应点出越界的仓库：gh ${args.join(" ")}`).toContain("other/repo");
  }
});

it("标准3：「往外写但不带文字」清单至少含 run:rerun、run:cancel，且不与只读表、带文字命令重叠", () => {
  const keys = noTextWriteSubcommands();
  expect(keys).toContain("run:rerun");
  expect(keys).toContain("run:cancel");
  for (const key of keys) {
    expect(outboundArgs.GH_SAFE_READ_SUBCOMMANDS.has(key), `${key} 不应同时在只读表里`).toBe(false);
  }
  // 带文字的命令照查，不能挪进这张清单（标准 2 第一条的两个例子）。
  expect(keys).not.toContain("pr:comment");
  expect(keys).not.toContain("issue:create");
});

it("标准3：清单里每一项都有放行测试——最简调用经判定放行", () => {
  const keys = noTextWriteSubcommands();
  expect(keys.length).toBeGreaterThan(0);
  for (const key of keys) {
    const [group, action] = splitKey(key);
    expect(
      analyzeGhCommand([group, action], { boundRepo: BOUND_REPO }),
      `清单项应放行：gh ${group} ${action}`,
    ).toMatchObject({ kind: "passthrough" });
  }
});

it("标准2：清单里每一项加不认识的参数、或 -R 指向别的仓库，一律照样拦", () => {
  for (const key of noTextWriteSubcommands()) {
    const [group, action] = splitKey(key);
    for (const args of [
      [group, action, "--nonexistent-future-flag-xyz"],
      [group, action, "-R", "other/repo"],
      [group, action, "--repo=other/repo"],
    ]) {
      expect(
        analyzeGhCommand(args, { boundRepo: BOUND_REPO }),
        `应拦下：gh ${args.join(" ")}`,
      ).toMatchObject({ kind: "deny" });
    }
  }
});
