// 验收预写（#1996 / #1702 第一块）：orca setup 安装时记下 AI 程序装在哪，不覆盖手写配置，不改已有字段语义，不给未装程序记空值。
// 只走命令行对外入口 runCli（setup --non-interactive --json）与配置文件 config.toml，不假设未定下来的配置项名字。
import { delimiter, dirname, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createWorld,
  disposeWorlds,
  fakeCommand,
  readText,
  runCli,
  writeText,
} from "../testing/setup-doctor.integration-helper.ts";

afterEach(disposeWorlds);

const SETUP = ["setup", "--non-interactive", "--json"] as const;
const CUSTOM_ROLE_ORCH = [
  "[roles.security_reviewer]",
  "layer = 2",
  'display_name = "Security reviewer"',
  'summary = "Reviews security diffs."',
  'invocation = "cli"',
  'ai_program = "claude"',
  'model = "sonnet"',
  'tool_policy = "read_only"',
  "",
].join("\n");

function collectTomlStringValues(value: unknown, out: string[] = []): readonly string[] {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectTomlStringValues(item, out);
  } else if (typeof value === "object" && value !== null && !(value instanceof Date)) {
    for (const child of Object.values(value)) collectTomlStringValues(child, out);
  }
  return out;
}

const ExistingFieldsSchema = z.looseObject({
  herdr: z.looseObject({
    bin: z.string(),
    reconnect_initial_ms: z.number(),
  }),
  tailscale: z.looseObject({
    bin: z.string(),
  }),
});

const ModelsPreserveSchema = z.looseObject({
  herdr: z.looseObject({ bin: z.string() }),
  tailscale: z.looseObject({ bin: z.string() }),
  models: z.array(
    z.looseObject({
      role: z.string(),
      provider: z.string(),
      model: z.string(),
      command: z.array(z.string()),
    }),
  ),
});

it("要求2（现在必红）：claude、agy、codex 装在自定义目录时，setup 后 config.toml 记下这三个和 hc 的绝对路径", async () => {
  const { sb, host } = await createWorld({ ai: [] });
  const customDir = join(sb.root, "custom-ai-bin");
  const claudePath = await fakeCommand(sb, "claude", 'echo "claude 1.0.0"', customDir);
  const agyPath = await fakeCommand(sb, "agy", 'echo "agy 1.0.0"', customDir);
  const codexPath = await fakeCommand(sb, "codex", 'echo "codex 1.0.0"', customDir);
  const hcPath = join(sb.fakeBin, "hc");
  const setupPath = [customDir, sb.env["PATH"] ?? ""].join(delimiter);
  sb.env["PATH"] = setupPath;
  vi.stubEnv("PATH", setupPath);

  await runCli(sb, host, SETUP, { PATH: setupPath });

  const parsed = parseToml(await readText(sb.configFile));
  const values = collectTomlStringValues(parsed);
  expect({
    hc: values.includes(hcPath),
    claude: values.includes(claudePath),
    agy: values.includes(agyPath),
    codex: values.includes(codexPath),
  }).toEqual({
    hc: true,
    claude: true,
    agy: true,
    codex: true,
  });
});

it("要求3（守住）：用户手写过的 [[models]] 启动命令、herdr.bin、tailscale.bin 与注释，setup 不覆盖", async () => {
  const { sb, host } = await createWorld({ ai: [] });
  const customDir = join(sb.root, "custom-ai-bin");
  await fakeCommand(sb, "claude", 'echo "claude 1.0.0"', customDir);
  await fakeCommand(sb, "agy", 'echo "agy 1.0.0"', customDir);
  await fakeCommand(sb, "codex", 'echo "codex 1.0.0"', customDir);
  const handHc = await fakeCommand(sb, "hc", 'echo "hc 0.1.23"', join(sb.root, "hand-hc"));
  const handTs = await fakeCommand(sb, "tailscale", "exit 0", join(sb.root, "hand-ts"));
  const handClaude = await fakeCommand(sb, "claude", 'echo "claude custom"', join(sb.root, "hand-claude"));
  const setupPath = [customDir, sb.env["PATH"] ?? ""].join(delimiter);
  sb.env["PATH"] = setupPath;
  vi.stubEnv("PATH", setupPath);

  await writeText(join(dirname(sb.configFile), "orchestration.toml"), CUSTOM_ROLE_ORCH);
  await writeText(
    sb.configFile,
    [
      "# owner note: keep me",
      "[herdr]",
      `bin = "${handHc}"`,
      "reconnect_initial_ms = 700",
      "",
      "[tailscale]",
      `bin = "${handTs}"`,
      "",
      "[[models]]",
      'role = "security_reviewer"',
      'provider = "claude"',
      'model = "sonnet"',
      `command = ["${handClaude}", "--print"]`,
      "",
    ].join("\n"),
  );

  await runCli(sb, host, SETUP, { PATH: setupPath });

  const written = await readText(sb.configFile);
  const parsed = ModelsPreserveSchema.parse(parseToml(written));
  expect({
    note: written.includes("# owner note: keep me"),
    herdrBin: parsed.herdr.bin,
    tailscaleBin: parsed.tailscale.bin,
    modelCommand: parsed.models[0]?.command,
  }).toEqual({
    note: true,
    herdrBin: handHc,
    tailscaleBin: handTs,
    modelCommand: [handClaude, "--print"],
  });
});

it("要求4（守住）：config.toml 已有字段 herdr.bin、tailscale.bin 与 reconnect_initial_ms 语义不变", async () => {
  const { sb, host } = await createWorld({ ai: ["claude", "codex"] });
  await writeText(sb.configFile, "[herdr]\nreconnect_initial_ms = 650\n");

  await runCli(sb, host, SETUP);

  const parsed = ExistingFieldsSchema.parse(parseToml(await readText(sb.configFile)));
  expect({
    herdrBin: parsed.herdr.bin,
    reconnectInitialMs: parsed.herdr.reconnect_initial_ms,
    tailscaleBin: parsed.tailscale.bin,
  }).toEqual({
    herdrBin: join(sb.fakeBin, "hc"),
    reconnectInitialMs: 650,
    tailscaleBin: join(sb.fakeBin, "tailscale"),
  });
});

it("要求5（守住·安装侧）：未安装的 agy、codex 在 config.toml 里不记空值也不记假路径", async () => {
  const { sb, host } = await createWorld({ ai: [] });
  const customDir = join(sb.root, "only-claude-bin");
  await fakeCommand(sb, "claude", 'echo "claude 1.0.0"', customDir);
  const setupPath = [customDir, sb.env["PATH"] ?? ""].join(delimiter);
  sb.env["PATH"] = setupPath;
  vi.stubEnv("PATH", setupPath);

  await runCli(sb, host, SETUP, { PATH: setupPath });

  const parsed = parseToml(await readText(sb.configFile));
  const values = collectTomlStringValues(parsed);
  expect(values.filter((v) => v.trim().length === 0)).toEqual([]);
  expect(values.filter((v) => /(?:^|\/)(?:agy|codex)$/u.test(v))).toEqual([]);
});
