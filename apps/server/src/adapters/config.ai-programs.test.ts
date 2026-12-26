// orca setup 会往 config.toml 写 [ai_programs]，服务端读的是同一份文件：认不得这一节，看板服务就起不来。
import { applyMissingConfigTomlEntries } from "@orca-board/host-runtime";
import { expect, it } from "vitest";
import { loadServerConfig } from "./config.ts";

it("安装写进 [ai_programs] 以后，服务端照常读得了这份配置", () => {
  const written = applyMissingConfigTomlEntries("[herdr]\nreconnect_initial_ms = 650\n", [
    { section: "herdr", key: "bin", value: "/opt/tools/bin/hc" },
    { section: "ai_programs", key: "claude", value: "/opt/tools/bin/claude" },
    { section: "ai_programs", key: "agy", value: "/opt/tools/bin/agy" },
    { section: "ai_programs", key: "codex", value: "/opt/tools/bin/codex" },
  ]);
  expect(written).toContain("[ai_programs]");

  const config = loadServerConfig({
    env: {},
    homeDir: "/nonexistent-home",
    readFileText: (filePath) => (filePath.endsWith("config.toml") ? written : null),
  });

  expect(config.herdr).toMatchObject({ bin: "/opt/tools/bin/hc", reconnect_initial_ms: 650 });
});
