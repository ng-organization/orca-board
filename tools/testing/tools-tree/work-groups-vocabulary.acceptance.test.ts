import { describe, expect, it } from "vitest";
import { checkBlockStructureAndNaming } from "../../layout/structure-rules.ts";
import {
  DISALLOWED_TECH_DIRS,
  FEATURE_NAME_SET,
  FEATURE_VOCABULARY,
} from "../../layout/vocabulary.ts";

const EXISTING_FEATURE_TERMS: ReadonlyArray<readonly [string, string | null]> = [
  ["agents", null],
  ["api-definition", null],
  ["config", null],
  ["conversation", "对话"],
  ["credentials", null],
  ["env", null],
  ["files", null],
  ["gh", null],
  ["git", null],
  ["leak-guard", "防泄露"],
  ["pairing", null],
  ["paths", null],
  ["questions", "问题"],
  ["release", null],
  ["system-service", null],
  ["tar", null],
  ["terminals", "终端"],
];

const EXISTING_DISALLOWED_TECH_DIRS = [
  "components",
  "handlers",
  "helpers",
  "hooks",
  "lib",
  "stores",
  "types",
  "utils",
] as const;

describe("功能词表增补 work-groups（#791）", () => {
  it("FEATURE_VOCABULARY 有 work-groups 词条，对应正式词「工作组」且说明非空", () => {
    const matches = FEATURE_VOCABULARY.filter((entry) => entry.name === "work-groups");
    expect(matches).toHaveLength(1);
    const [entry] = matches;
    expect(entry?.glossaryTerm).toBe("工作组");
    expect(entry?.description.trim().length ?? 0).toBeGreaterThan(0);
  });

  it("FEATURE_VOCABULARY 整体按名字严格字母序排列（同时排除重名）", () => {
    const names = FEATURE_VOCABULARY.map((entry) => entry.name);
    for (let i = 1; i < names.length; i += 1) {
      const prev = names[i - 1] ?? "";
      const curr = names[i] ?? "";
      expect(prev < curr, `${prev} 应排在 ${curr} 之前且不重名`).toBe(true);
    }
  });

  it("FEATURE_NAME_SET 含 work-groups", () => {
    expect(FEATURE_NAME_SET.has("work-groups")).toBe(true);
  });

  it("目录结构检查接受包与后台下的 work-groups/ 功能目录", () => {
    expect(
      checkBlockStructureAndNaming("packages/contract", [
        "packages/contract/package.json",
        "packages/contract/src/index.ts",
        "packages/contract/src/work-groups/group-contract.ts",
        "packages/contract/src/work-groups/group-contract.test.ts",
      ]),
    ).toEqual([]);
    expect(
      checkBlockStructureAndNaming("apps/server", [
        "apps/server/src/index.ts",
        "apps/server/src/api/work-groups/route.ts",
        "apps/server/src/service/work-groups/dispatcher.ts",
      ]),
    ).toEqual([]);
  });

  it("既有功能词及其正式词全部保留、未被删改", () => {
    const byName = new Map(FEATURE_VOCABULARY.map((entry) => [entry.name, entry]));
    for (const [name, glossaryTerm] of EXISTING_FEATURE_TERMS) {
      expect(FEATURE_NAME_SET.has(name), name).toBe(true);
      expect(byName.get(name)?.glossaryTerm, name).toBe(glossaryTerm);
    }
    expect(FEATURE_NAME_SET.has("work-groups")).toBe(true);
    expect(FEATURE_VOCABULARY.length).toBeGreaterThanOrEqual(EXISTING_FEATURE_TERMS.length + 1);
    expect(FEATURE_NAME_SET.size).toBe(FEATURE_VOCABULARY.length);
  });

  it("禁用技术分类目录全部保留，且 work-groups 不与之冲突", () => {
    for (const dir of EXISTING_DISALLOWED_TECH_DIRS) {
      expect(DISALLOWED_TECH_DIRS.has(dir), dir).toBe(true);
    }
    expect(DISALLOWED_TECH_DIRS.size).toBeGreaterThanOrEqual(EXISTING_DISALLOWED_TECH_DIRS.length);
    expect(DISALLOWED_TECH_DIRS.has("work-groups")).toBe(false);
  });
});
