// unit-port-guard 集成测试写进子 vitest 的几份小测试源码：各自在不同时机连真端口、把错误吞掉。
// 端口和主机都拼出来、不写字面，免得报错时印出的源码片段让「点名了地址」白白成立。
function hostExpr(kind: "ipv4" | "localhost"): string {
  return kind === "ipv4" ? '["127", "0", "0", "1"].join(".")' : '["local", "host"].join("")';
}

export function delayedProbeSource(scheduler: "setTimeout" | "setImmediate", marker: string): string {
  const triggerBody = scheduler === "setTimeout" ? "setTimeout(attempt, 0);" : "setImmediate(attempt);";
  return [
    'import { writeFileSync } from "node:fs";',
    'import { Socket } from "node:net";',
    'import { it } from "vitest";',
    `const host = ${hostExpr("ipv4")};`,
    "const port = 2999 + 1;",
    'it("delayed-case", () => {',
    "  const attempt = () => {",
    `    writeFileSync(${JSON.stringify(marker)}, "fired");`,
    '    const s = new Socket(); s.on("error", () => {}); s.connect(port, host);',
    "  };",
    `  ${triggerBody}`,
    "});",
    "",
  ].join("\n");
}

export function stopHookProbeSource(marker: string): string {
  return [
    'import { writeFileSync } from "node:fs";',
    'import { Socket } from "node:net";',
    'import { it } from "vitest";',
    `const host = ${hostExpr("ipv4")};`,
    "const port = 2999 + 1;",
    "let ran = false;",
    'process.on("message", (msg) => {',
    '  if (ran || typeof msg !== "object" || msg === null || msg.type !== "stop") return;',
    "  ran = true;",
    "  const until = Date.now() + 500;",
    "  while (Date.now() < until) { /* wait past early globalSetup teardown */ }",
    '  const s = new Socket(); s.on("error", () => {}); s.connect(port, host);',
    `  writeFileSync(${JSON.stringify(marker)}, "fired");`,
    "});",
    'it("stop-hook-case", () => {});',
    "",
  ].join("\n");
}

export function zeroConnectProbeSource(port: number, reportPath: string): string {
  return [
    'import { writeFileSync } from "node:fs";',
    'import { Socket } from "node:net";',
    'import { it } from "vitest";',
    `const host = ${hostExpr("ipv4")};`,
    `const port = ${String(port - 1)} + 1;`,
    'it("captures-code", async () => {',
    "  const err = await new Promise((done) => {",
    "    const s = new Socket();",
    '    s.once("error", done);',
    '    s.once("connect", () => { s.destroy(); done(null); });',
    "    s.connect(port, host);",
    "  });",
    `  writeFileSync(${JSON.stringify(reportPath)}, String(err?.code ?? "NO_ERROR"));`,
    "});",
    "",
  ].join("\n");
}

export const AFTER_ALL_PROBE_SOURCE = [
  'import { Socket } from "node:net";',
  'import { afterAll, it } from "vitest";',
  `const host = ${hostExpr("localhost")};`,
  "const port = 2999 + 1;",
  'afterAll(() => { const s = new Socket(); s.on("error", () => {}); s.connect({ host, port }); });',
  'it("trivial-pass", () => {});',
  "",
].join("\n");

export const MULTI_VIOLATIONS_PROBE_SOURCE = [
  'import { Socket } from "node:net";',
  'import { it } from "vitest";',
  `const hostA = ${hostExpr("ipv4")};`,
  `const hostB = ${hostExpr("localhost")};`,
  'it("hits-two-ports", () => {',
  '  const a = new Socket(); a.on("error", () => {}); a.connect(2999 + 1, hostA);',
  '  const b = new Socket(); b.on("error", () => {}); b.connect({ host: hostB, port: 3000 + 1 });',
  "});",
  "",
].join("\n");
