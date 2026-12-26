// 验收预写（#1996 / #1702 第一块）：安装时记下自定义目录里的 claude、agy、codex（与 hc）后，
// 收窄 PATH 到 /usr/bin:/bin，orca doctor 仍认得出已装的三个，且不会把未装的程序误报为已装。
// 只走命令行对外入口 runCli（setup / doctor --json），不假设未定下来的配置项或检查项名字。
import { delimiter, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, expect, it, vi } from "vitest";
import {
  createWorld,
  disposeWorlds,
  fakeCommand,
  findCheck,
  isPass,
  listChecks,
  parseDoc,
  readText,
  runCli,
} from "../testing/setup-doctor.integration-helper.ts";

afterEach(disposeWorlds);

const SETUP = ["setup", "--non-interactive", "--json"] as const;
const DOCTOR = ["doctor", "--json"] as const;
const NARROW_PATH = "/usr/bin:/bin";
const AI_BINS = ["claude", "agy", "codex"] as const;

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

it("要求1（现在必红）：custom 目录装有 hc/claude/agy/codex，setup 后把 PATH 缩到 /usr/bin:/bin，doctor 仍认得出这三个", async () => {
  const { sb, host } = await createWorld({ ai: [] });
  const customDir = join(sb.root, "custom-ai-bin");
  await fakeCommand(sb, "claude", 'echo "claude 1.0.0"', customDir);
  await fakeCommand(sb, "agy", 'echo "agy 1.0.0"', customDir);
  await fakeCommand(sb, "codex", 'echo "codex 1.0.0"', customDir);
  const setupPath = [customDir, sb.env["PATH"] ?? ""].join(delimiter);
  sb.env["PATH"] = setupPath;
  vi.stubEnv("PATH", setupPath);

  await runCli(sb, host, SETUP, { PATH: setupPath });

  sb.env["PATH"] = NARROW_PATH;
  vi.stubEnv("PATH", NARROW_PATH);
  const run = await runCli(sb, host, DOCTOR, { PATH: NARROW_PATH });
  const doc = parseDoc(run.stdout);
  const checks = listChecks(doc);
  const aiChecks = checks.filter((c) => /ai[_-]?program|claude|agy|codex/iu.test(`${c.id} ${c.text}`));
  const aiText = aiChecks.map((c) => c.text).join("\n");
  const aiCheck = findCheck(doc, /^ai[_-]?programs?$/iu);

  expect(aiChecks.length, JSON.stringify(checks.map((c) => [c.id, c.status]))).toBeGreaterThan(0);
  expect(AI_BINS.filter((bin) => !aiText.includes(bin)), aiText).toEqual([]);
  expect(
    aiCheck !== undefined ? isPass(aiCheck.status) : aiChecks.every((c) => isPass(c.status)),
    aiText,
  ).toBe(true);
});

it("要求5（守住·体检侧）：codex 未安装时，setup 后收窄 PATH，doctor 不把 codex 误报为已装，config.toml 不记空值且不被体检改写", async () => {
  const { sb, host } = await createWorld({ ai: [] });
  const customDir = join(sb.root, "partial-ai-bin");
  await fakeCommand(sb, "claude", 'echo "claude 1.0.0"', customDir);
  await fakeCommand(sb, "agy", 'echo "agy 1.0.0"', customDir);
  const setupPath = [customDir, sb.env["PATH"] ?? ""].join(delimiter);
  sb.env["PATH"] = setupPath;
  vi.stubEnv("PATH", setupPath);

  await runCli(sb, host, SETUP, { PATH: setupPath });
  const configBefore = await readText(sb.configFile);

  sb.env["PATH"] = NARROW_PATH;
  vi.stubEnv("PATH", NARROW_PATH);
  const run = await runCli(sb, host, DOCTOR, { PATH: NARROW_PATH });
  const configAfter = await readText(sb.configFile);
  const parsed = parseToml(configAfter);
  const values = collectTomlStringValues(parsed);
  const checks = listChecks(parseDoc(run.stdout));
  const codexPassChecks = checks.filter(
    (c) => /codex/iu.test(c.id) && isPass(c.status),
  );
  const aiProgramCheck = findCheck(parseDoc(run.stdout), /^ai[_-]?programs?$/iu);

  expect(configAfter).toBe(configBefore);
  expect(values.filter((v) => v.trim().length === 0)).toEqual([]);
  expect(values.filter((v) => /(?:^|\/)codex$/u.test(v))).toEqual([]);
  expect(codexPassChecks).toEqual([]);
  expect(
    aiProgramCheck?.text.includes('"found"') === true && aiProgramCheck.text.includes("codex"),
    aiProgramCheck?.text,
  ).toBe(false);
});
