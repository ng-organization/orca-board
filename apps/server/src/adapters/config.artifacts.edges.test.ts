// [artifacts] 的边角：留几天有上限。
import { expect, it } from "vitest";
import { loadServerConfig } from "./config.ts";

const loadWith = (days: number): ReturnType<typeof loadServerConfig> =>
  loadServerConfig({ env: { ORCA_HOME: "/tmp/orca-artifacts-config-test" }, readFileText: () => `[artifacts]\nretention_days = ${String(days)}` });

it("retention_days 最多 36500", () => {
  expect(loadWith(36_500).artifacts.retention_days).toBe(36_500);
});

it("retention_days 超过 36500：读配置报错，写明行号和项名", () => {
  expect(() => loadWith(36_501)).toThrow(/:2 \(artifacts\.retention_days\)/u);
});
