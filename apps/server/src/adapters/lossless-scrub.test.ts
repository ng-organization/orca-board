import { expect, it } from "vitest";
import { sanitizeAiOutput } from "./ai-output-sanitizer.ts";
import { sanitizeLogString, type SanitizerContext } from "./log-sanitizer.ts";

const CONTEXT: SanitizerContext = {
  homeDir: "/srv/people/alice",
  hostName: "secret-workstation",
  remoteMachines: [{ machineCode: "m2", name: "remote-laptop", host: "", target: "carol@box.example.net" }],
};

const SIDES = [
  { side: "日志", pass: (text: string): unknown => sanitizeLogString(text, CONTEXT) },
  { side: "出口", pass: (text: string): unknown => sanitizeAiOutput(text, CONTEXT) },
] as const;

const ESCAPED_COLORS = [String.raw`\u001b[31m`, String.raw`\x1B[1;31m`, String.raw`\033[0m`] as const;

it.each(SIDES)("$side：转义写法的颜色码夹在敏感内容中间，不留半截，颜色码还在", ({ pass }) => {
  for (const color of ESCAPED_COLORS) {
    const text = `令牌 orca_super_${color}secret_token_999999 账号 dev@exam${color}ple.com 在 remote-${color}laptop 上`;
    expect(pass(text)).toBe(`令牌 [redacted]${color} 账号 [redacted-email]${color} 在 m2${color} 上`);
  }
});

it.each(SIDES)("$side：转义颜色码隔开的两个词，只洗后面的邮箱，git@ 地址不动", ({ pass }) => {
  for (const color of ESCAPED_COLORS) {
    expect(pass(`OK${color}dev@corp.com`)).toBe(`OK${color}[redacted-email]`);
    expect(pass(`OK${color}git@github.com:acme/a.git`)).toBe(`OK${color}git@github.com:acme/a.git`);
  }
});

it.each(SIDES)("$side：登记的地址后面直接跟着家目录，两样都洗", ({ pass }) => {
  expect(pass("克隆 ssh://carol@box.example.net/home/carol/a.git 失败")).toBe("克隆 ssh://m2~/a.git 失败");
  expect(pass("克隆 ssh://carol@box.example.net:22/Users/carol/a.git 失败")).toBe("克隆 ssh://m2:22~/a.git 失败");
});

it.each(SIDES)("$side：1 MB 的一行字，每 200 字一个 Version 说明行，末尾只有私钥的 END，1 秒内洗完", ({ pass }) => {
  const chunk = `Version: ${"中文".repeat(100)}`.slice(0, 199);
  const text = `${`${chunk} `.repeat(5_243)}-----END PGP PRIVATE KEY BLOCK-----`;
  const startedAt = performance.now();
  const washed = String(pass(text));
  expect(performance.now() - startedAt).toBeLessThan(1_000);
  expect(washed.startsWith(chunk)).toBe(true);
  expect(washed.endsWith("-----END PGP PRIVATE KEY BLOCK-----")).toBe(true);
});
