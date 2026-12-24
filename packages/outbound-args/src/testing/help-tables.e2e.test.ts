// 对本机真 gh 逐个子命令跑 --help：子进程很多，所以在 e2e 层。
import { expect, it } from "vitest";
import {
  GENERATED_GH_NO_TEXT_WRITE_RULES,
  GENERATED_GH_READ_RULES,
  GH_NO_TEXT_WRITE_SUBCOMMANDS,
  GH_SAFE_READ_SUBCOMMANDS,
  analyzeGhCommand,
  type CompactGhReadRuleTuple,
} from "../index.ts";
import { mapWithConcurrency, parseRealGhFlags, resolveRealBin, runHelpAsync } from "./help-tables-test-fixture.ts";

function assertUsageRepoPosMode(key: string, repoPosMode: 0 | 1 | 2 | undefined, text: string): void {
  const usageLine = /^USAGE\n\s+([^\n]+)/mu.exec(text)?.[1]?.trim() ?? "";
  const usageHasUrl = /<urls?>/u.test(usageLine);
  if (repoPosMode === 2) expect(usageHasUrl, `${key} 标为 repoPosMode=2 但 USAGE 不含 <url>`).toBe(true);
  if (repoPosMode === 0 && key !== "gist:view") expect(usageHasUrl, `${key} 标为 repoPosMode=0 但 USAGE 含 <url>`).toBe(false);
}

async function verifyGhTableAgainstRealHelp(
  ghBin: string,
  keys: readonly string[],
  table: Readonly<Record<string, CompactGhReadRuleTuple>>,
  bound: string,
): Promise<void> {
  const helpTexts = await mapWithConcurrency(keys, 16, async (key) => {
    const [group, action] = key.split(":");
    return {
      key,
      group: group ?? "",
      action: action ?? "",
      text: group !== undefined && action !== undefined ? await runHelpAsync(ghBin, [group, action, "--help"], true) : "",
    };
  });

  const missingFlags: string[] = [];
  for (const { key, group, action, text } of helpTexts) {
    expect(text, `真 gh ${group} ${action} --help 应返回完整帮助`).toMatch(/^USAGE$/mu);
    const tuple = table[key];
    expect(tuple, `缺少生成表项：${key}`).toBeDefined();
    assertUsageRepoPosMode(key, tuple?.[4], text);
    const boolLongSet = new Set((tuple?.[0] ?? "").split(" ").filter(Boolean));
    const valLongSet = new Set((tuple?.[1] ?? "").split(" ").filter(Boolean));
    const real = parseRealGhFlags(text);
    for (const f of real.valLong) { if (!valLongSet.has(f)) missingFlags.push(`${key} valLong ${f}`); }
    for (const f of real.boolLong) { if (!boolLongSet.has(f)) missingFlags.push(`${key} boolLong ${f}`); }
    expect(
      analyzeGhCommand([group, action, "--nonexistent-future-flag-xyz"], { boundRepo: bound }),
      `${key} 未知选项必须 fail-closed`,
    ).toMatchObject({ kind: "deny", code: "unrecognized_flag" });
  }
  expect(missingFlags, `漏掉真实 gh --help 选项：\n${missingFlags.join("\n")}`).toEqual([]);
}

it("机械对照本机真 gh 读子命令与无文字写子命令 --help：选项表完整同步、跨仓/路径穿越全拒", async () => {
  const ghBin = await resolveRealBin("gh");
  const bound = "ng-technology-llc/orca-board";
  await verifyGhTableAgainstRealHelp(ghBin, [...GH_SAFE_READ_SUBCOMMANDS], GENERATED_GH_READ_RULES, bound);
  await verifyGhTableAgainstRealHelp(ghBin, [...GH_NO_TEXT_WRITE_SUBCOMMANDS], GENERATED_GH_NO_TEXT_WRITE_RULES, bound);

  for (const args of [
    ["repo", "view", "-b", bound, "other-org/private"],
    ["repo", "view", bound, "other-org/private"],
    ["repo", "clone", bound, "./dir", "extra-arg"],
    ["pr", "view", "https://github.com/other-org/private/pull/1"],
    ["api", "-X", "POST", `repos/${bound}/../../other/repo/issues/1/comments`, "-f", "body=x"],
    ["api", "-X", "POST", `repos/${bound}/%2e%2e/other/repo/issues/1/comments`, "-f", "body=x"],
    ["api", "-X", "POST", `repos/${bound}/./issues/1/comments`, "-f", "body=x"],
    ["api", "-X", "POST", `repos/${bound}/issues%2f1`, "-f", "body=x"],
    ["api", "-X", "POST", `repos/${bound}\\..\\other`, "-f", "body=x"],
  ]) {
    expect(analyzeGhCommand(args, { boundRepo: bound }), `绑定仓库下必须拒绝：gh ${args.join(" ")}`).toMatchObject({
      kind: "deny",
      code: "repo_mismatch",
    });
  }

  for (const safeArgs of [
    ["pr", "view", "feat/166-outbound-args"],
    ["pr", "checks", "feat/166-outbound-args"],
    ["pr", "diff", "feat/166-outbound-args"],
    ["search", "code", "packages/outbound-args", "-R", bound],
    ["release", "verify-asset", "v1.0.0", "dist/app.tar.gz", "-R", bound],
  ]) {
    expect(analyzeGhCommand(safeArgs, { boundRepo: bound }), `含斜杠分支名/路径/搜索词必须放行：gh ${safeArgs.join(" ")}`).toMatchObject({
      kind: "passthrough",
    });
  }
});
