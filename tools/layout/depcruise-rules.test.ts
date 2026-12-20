import { expect, it } from "vitest";
import {
  HOST_RUNTIME_CAPABILITY_RULE,
  HOST_RUNTIME_CAPABILITY_RULES,
  HOST_RUNTIME_SUBPROCESS_ALLOWLIST,
  HOST_RUNTIME_SUBPROCESS_RULE,
  TEST_DIR_PATH_PATTERN,
  buildSharedBoundaryRules,
} from "./depcruise-rules.ts";

it("HOST_RUNTIME_CAPABILITY_RULE 覆盖整个 packages/host-runtime 且不对 .test.ts 开豁免", () => {
  expect(HOST_RUNTIME_CAPABILITY_RULE.from.path).toBe("^packages/host-runtime/");
  expect(HOST_RUNTIME_CAPABILITY_RULE.from.pathNot).toBeUndefined();
});

it("为已打开块生成根锚定的 shared 边界规则（含包、后台三层与 tools）", () => {
  const rules = buildSharedBoundaryRules([
    "packages/contract",
    "apps/server",
    "tools",
  ]);
  expect(rules).toHaveLength(4);
  for (const rule of rules) {
    expect(rule.severity).toBe("error");
    expect(typeof rule.from.path === "string" && rule.from.path.startsWith("^")).toBe(true);
    expect("to" in rule && typeof rule.to.path === "string" && rule.to.path.startsWith("^")).toBe(
      true,
    );
  }
});

it("TEST_DIR_PATH_PATTERN 精确匹配 testing/，不误伤普通目录", () => {
  const re = new RegExp(TEST_DIR_PATH_PATTERN, "u");
  expect(re.test("packages/contract/src/testing/fake.ts")).toBe(true);
  expect(re.test("tools/testing/helper.ts")).toBe(true);
  expect(re.test("packages/contract/src/config/port.ts")).toBe(false);
});

it("HOST_RUNTIME_SUBPROCESS_RULE 仅放行 bridge.ts 与 bridge-quota-dump.ts 两个文件", () => {
  expect(HOST_RUNTIME_CAPABILITY_RULES).toEqual([
    HOST_RUNTIME_CAPABILITY_RULE,
    HOST_RUNTIME_SUBPROCESS_RULE,
  ]);
  expect(HOST_RUNTIME_SUBPROCESS_ALLOWLIST).toEqual([
    "packages/host-runtime/src/claude-statusline/bridge.ts",
    "packages/host-runtime/src/claude-statusline/bridge-quota-dump.ts",
  ]);
  const pathNot = HOST_RUNTIME_SUBPROCESS_RULE.from.pathNot;
  expect(typeof pathNot).toBe("string");
  const allowRe = new RegExp(typeof pathNot === "string" ? pathNot : "", "u");
  expect(allowRe.test("packages/host-runtime/src/claude-statusline/bridge.ts")).toBe(true);
  expect(allowRe.test("packages/host-runtime/src/claude-statusline/bridge-quota-dump.ts")).toBe(true);
  expect(allowRe.test("packages/host-runtime/src/claude-statusline/lifecycle.ts")).toBe(false);
  expect(allowRe.test("packages/host-runtime/src/claude-statusline/lifecycle-teardown.ts")).toBe(false);
  expect(allowRe.test("packages/host-runtime/src/claude-statusline/settings-file.ts")).toBe(false);
  expect(allowRe.test("packages/host-runtime/src/claude-statusline/wrapper-script.ts")).toBe(false);
  expect(allowRe.test("packages/host-runtime/src/claude-statusline/bridge.ts.bak")).toBe(false);
  expect(allowRe.test("packages/host-runtime/src/index.ts")).toBe(false);
});
