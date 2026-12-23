// 原话库缓存怎么跟上对话文件：时间窗、增量读取、坏了重建。
import { chmodSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { afterAll, beforeEach, expect, it } from "vitest";
import { cleanupGuardTempDirs } from "../../testing/real-program-guard/guard-workspace.ts";
import {
  OWNER,
  agyAiLine,
  agyOwnerLine,
  check,
  claudeAiLine,
  claudeOwnerLine,
  createWorkspace,
  foundAmong,
  listCacheFiles,
  probeOf,
  runInProcess,
  runSub,
  update,
  type CliRun,
  type Verdict,
  type Workspace,
} from "./owner-quote-test-fixture.ts";
import { DAY_MS, fakeQuote, writeAgyConversation, writeClaudeConversation } from "./owner-quote-role-test-fixture.ts";

let ws: Workspace;

beforeEach(async () => {
  ws = await createWorkspace();
});

afterAll(cleanupGuardTempDirs);

const sizeOf = (file: string): number => statSync(file).size;

// ---------- 时间窗 ----------

it("默认只比最近 14 天（按每条消息自己的时间），--days、--now 改了当场改判，同一份缓存不重读对话", async () => {
  const now = Date.now();
  // 12 天前那句多推 1 小时：往后拨 2 天就明确在 14 天以外，不碰「正好 14 天」。
  const ages = [["15 天前", 15 * DAY_MS], ["13 天前", 13 * DAY_MS], ["12 天前", 12 * DAY_MS + 3_600_000], ["1 天前", DAY_MS]] as const;
  const turnsOf = (format: string): { text: string; at: number }[] => ages.map(([age, ms]) => ({ text: fakeQuote(`${format} ${age}`), at: now - ms }));
  writeClaudeConversation(ws.claudeRoot, { sessionId: "claude-window", cwd: "/tmp/shop-repo", turns: turnsOf("Claude") });
  writeAgyConversation(ws.agyRoot, { sessionId: "agy-window", turns: turnsOf("agy") });
  const names = ["Claude", "agy"].flatMap((format) => ages.map(([age]) => `${format} ${age}`));
  const within = (...found: readonly string[]): string[] => names.filter((name) => found.some((age) => name.endsWith(` ${age}`)));
  const later = { args: ["--now", new Date(now + 2 * DAY_MS).toISOString()] };

  expect((await update(ws)).files).toBe(4);
  expect({
    byDefault: await foundAmong(ws, names),
    days30: await foundAmong(ws, names, { args: ["--days", "30"] }),
    twoDaysLater: await foundAmong(ws, names, later),
    bytesReread: (await update(ws, later)).bytesRead,
  }).toEqual({
    byDefault: within("13 天前", "12 天前", "1 天前"),
    days30: names,
    twoDaysLater: within("1 天前"),
    bytesReread: 0,
  });
  expect([(await check(ws, OWNER.zhCard)).matched, (await check(ws, OWNER.enExport)).matched], "没有时间戳、文件刚写的照旧查得到").toEqual([true, true]);
});

// ---------- 增量读取 ----------

it("追加一句只读追加的那几个字节，新话当场查得到；没变的文件不重读", async () => {
  const names = ["Claude 追加", "agy 追加"];
  expect(await update(ws)).toEqual({ files: 2, bytesRead: sizeOf(ws.claudeFile) + sizeOf(ws.agyFile) });
  expect(await foundAmong(ws, names)).toEqual([]);
  expect((await update(ws)).bytesRead).toBe(0);

  for (const [i, { file, line }] of [
    { file: ws.claudeFile, line: claudeOwnerLine(fakeQuote("Claude 追加")) },
    { file: ws.agyFile, line: agyOwnerLine(fakeQuote("agy 追加")) },
  ].entries()) {
    writeFileSync(file, line, { flag: "a" });
    expect((await update(ws)).bytesRead).toBe(Buffer.byteLength(line, "utf8"));
    expect(await foundAmong(ws, names)).toEqual(names.slice(0, i + 1));
  }
});

it("对话文件被原地截短：只重读这一份，旧话不再命中，新话查得到，另一份不丢", async () => {
  await update(ws);
  const shorter = claudeOwnerLine(fakeQuote("截短以后"));
  expect(Buffer.byteLength(shorter, "utf8")).toBeLessThan(sizeOf(ws.claudeFile));
  writeFileSync(ws.claudeFile, shorter);

  expect(await update(ws)).toEqual({ files: 2, bytesRead: Buffer.byteLength(shorter, "utf8") });
  expect(await foundAmong(ws, ["截短以后"])).toEqual(["截短以后"]);
  expect([(await check(ws, OWNER.zhMoney)).matched, (await check(ws, OWNER.zhCard)).matched]).toEqual([true, false]);
});

it("对话文件被换成更大的另一份、新话在开头：整份重读，新话查得到，另一份不丢", async () => {
  await update(ws);
  const replacement = agyOwnerLine(fakeQuote("换过以后")) + agyAiLine("先把权限表按部门排好，再逐个核对新账号能看到的目录").repeat(40);
  expect(Buffer.byteLength(replacement, "utf8")).toBeGreaterThan(sizeOf(ws.agyFile));
  const staged = join(ws.dir, "replacement.jsonl");
  writeFileSync(staged, replacement);
  renameSync(staged, ws.agyFile);

  expect(await update(ws)).toEqual({ files: 2, bytesRead: Buffer.byteLength(replacement, "utf8") });
  expect(await foundAmong(ws, ["换过以后"])).toEqual(["换过以后"]);
  expect([(await check(ws, OWNER.zhCard)).matched, (await check(ws, OWNER.zhMoney)).matched]).toEqual([true, false]);
});

it("对话很长、要分几次读时，正好跨在两次读交界上的那句也查得到", async () => {
  const line = claudeOwnerLine(fakeQuote("跨在交界上"));
  // 源码每次读 256 KB：前面垫到只剩半句，这一句就跨在交界上。
  const paddingBytes = 256 * 1024 - Math.floor(Buffer.byteLength(line, "utf8") / 2);
  const padding = claudeAiLine("a".repeat(paddingBytes - Buffer.byteLength(claudeAiLine(""), "utf8")));
  expect(Buffer.byteLength(padding, "utf8")).toBe(paddingBytes);
  writeFileSync(ws.claudeFile, padding + line);
  expect(await foundAmong(ws, ["跨在交界上"])).toEqual(["跨在交界上"]);
});

// ---------- 缓存坏了 ----------

function garbage(length: number): Buffer {
  let x = 12345;
  return Buffer.from(Array.from({ length: Math.max(length, 64) }, () => {
    x = (Math.imul(x, 1_103_515_245) + 12345) >>> 0;
    return x >>> 24;
  }));
}

const CORRUPTIONS: readonly { readonly label: string; readonly apply: (file: string) => void }[] = [
  { label: "被删掉", apply: (f) => { rmSync(f); } },
  { label: "被清空", apply: (f) => { truncateSync(f, 0); } },
  { label: "被乱写成随机字节", apply: (f) => { writeFileSync(f, garbage(sizeOf(f))); } },
  { label: "被截掉后一半", apply: (f) => { truncateSync(f, Math.floor(sizeOf(f) / 2)); } },
  { label: "变成形状不对的 JSON", apply: (f) => { writeFileSync(f, '{"files":-1,"bytesRead":"x","entries":[[1,2],[3]]}'); } },
];

it.each(CORRUPTIONS)("缓存文件$label：先 update 或直接 check 都不崩，判得跟新建的一样", async ({ apply }) => {
  // 一条走 prose、一条走 unstripped、一条不夹原话。
  const texts = [probeOf(OWNER.zhCard), `Note: \`${OWNER.enExport}\``, "这段文字跟谁都不沾边，查的时候应该什么也查不到"];
  const judge = async (cacheDir: string): Promise<Verdict[]> => {
    const verdicts = [];
    for (const text of texts) verdicts.push(await check(ws, text, { cacheDir }));
    return verdicts;
  };
  const corrupted = async (name: string): Promise<string> => {
    const cacheDir = join(ws.dir, name);
    await update(ws, { cacheDir });
    const files = listCacheFiles(cacheDir);
    expect(files.length).toBeGreaterThan(0);
    files.forEach(apply);
    return cacheDir;
  };
  const fresh = await judge(join(ws.dir, "fresh"));
  expect(fresh.map((v) => v.mode)).toEqual(["prose", "unstripped", null]);

  const updatedFirst = await corrupted("updated-first");
  expect((await update(ws, { cacheDir: updatedFirst })).files).toBe(2);
  expect(await judge(updatedFirst)).toEqual(fresh);
  for (const [i, text] of texts.entries()) {
    expect(await check(ws, text, { cacheDir: await corrupted(`checked-directly-${String(i)}`) })).toEqual(fresh[i]);
  }
});

it("对话文件、会话目录、上层目录、agy-swap 槽位哪一处没权限读：update、check 都退出 2，不当成没查到，也不漏路径", async () => {
  const slotsDir = join(ws.dir, "xdg-data", "agy-swap", "sessions");
  const slot = join(slotsDir, "7", "antigravity-cli");
  writeAgyConversation(slot, { sessionId: "agy-in-slot", turns: [{ text: fakeQuote("槽位里的") }] });
  const text = probeOf(fakeQuote("槽位里的"));
  expect((await runInProcess(ws, ["check"], text)).exitCode, "不带 --roots 时读得到槽位").toBe(1);

  const brain = join(ws.agyRoot, "brain");
  const explicit = [ws.claudeFile, dirname(ws.claudeFile), ws.claudeRoot, ws.agyFile, join(brain, basename(dirname(dirname(dirname(ws.agyFile))))), brain, ws.agyRoot];
  const byDefault = [join(slot, "brain", "agy-in-slot"), join(slot, "brain"), dirname(slot), slotsDir];
  const failed = { exitCode: 2, stdout: "", stderr: "owner-quote: transcript_unreadable (EACCES)\n" };
  for (const target of [...explicit, ...byDefault]) {
    const run = (sub: string): Promise<CliRun> => (byDefault.includes(target) ? runInProcess(ws, [sub], text) : runSub(ws, sub, text));
    const { mode } = statSync(target);
    chmodSync(target, 0);
    try {
      expect([await run("check"), await run("update")], relative(ws.dir, target)).toEqual([failed, failed]);
    } finally {
      chmodSync(target, mode);
    }
  }
});
