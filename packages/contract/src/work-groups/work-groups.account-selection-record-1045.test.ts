// #1045 验收测试（标准 5：无百分比挑号记录契约严格校验 + packages/contract/src/config/ 非测试文件上限）。
// 合法记录不在测试里手写，直接取 rankAccountCandidates 返回的 record（约定见 work-groups.account-ranking-1045.test.ts 文件头），
// 再往上加未声明键，AccountSelectionRecordSchema 必须拒收。
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { agyBinding, measured, quotaAccount, rank, readContractExport } from "../testing/account-ranking-test-fixture.ts";

const CONFIG_DIR = resolve(import.meta.dirname, "../config");
const TEST_FILE = /\.test\.tsx?$/u;
const FORBIDDEN_KEYS = ["usedPct", "resetsInHours", "email", "accountRef", "stderr"] as const;

function recordSchema(): z.ZodType {
  const schema = readContractExport("AccountSelectionRecordSchema");
  if (!(schema instanceof z.ZodType)) throw new Error("AccountSelectionRecordSchema 应是 zod schema");
  return schema;
}

function sampleRecord(): Record<string, unknown> {
  return rank({
    pool: ["agy-full", "agy-ok"],
    bindings: [agyBinding("agy-full", "1"), agyBinding("agy-ok", "2")],
    accounts: [quotaAccount("1", { fiveHour: measured(99, 2) }), quotaAccount("2")],
  }).record;
}

describe("标准 5：AccountSelectionRecordSchema 严格拒绝未声明键", () => {
  it("标准 5 挑号函数产出的记录能过 AccountSelectionRecordSchema，且不带百分比、倒计时与账号编号", () => {
    const record = sampleRecord();
    expect(recordSchema().safeParse(record).success).toBe(true);
    expect(record["selectedAlias"]).toBe("agy-ok");
    expect(JSON.stringify(record)).not.toMatch(/usedPct|resetsInHours|accountRef|accountId/u);
  });

  it.each(FORBIDDEN_KEYS)("标准 5 顶层多一个 %s 键时拒收", (key) => {
    const result = recordSchema().safeParse({ ...sampleRecord(), [key]: key === "usedPct" ? 42 : "x" });
    expect(result.success).toBe(false);
  });

  it("标准 5 skippedSample 条目里夹带 usedPct / resetsInHours 时拒收", () => {
    const record = sampleRecord();
    const samples = z.array(z.record(z.string(), z.unknown())).min(1).parse(record["skippedSample"]);
    for (const extra of [{ usedPct: 99 }, { resetsInHours: 1.5 }]) {
      const tampered = { ...record, skippedSample: samples.map((sample) => ({ ...sample, ...extra })) };
      expect(recordSchema().safeParse(tampered).success, JSON.stringify(extra)).toBe(false);
    }
  });
});

describe("标准 5：契约配置目录不超上限", () => {
  it("标准 5 packages/contract/src/config/ 直接放的非测试文件不超过 12 个（登记用的小文件不计）", () => {
    const nonTest = readdirSync(CONFIG_DIR, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !TEST_FILE.test(entry.name) && !/\.part(?:\.test)?\.ts$/u.test(entry.name))
      .map((entry) => entry.name);
    expect(nonTest.length, nonTest.join(", ")).toBeLessThanOrEqual(12);
  });
});
