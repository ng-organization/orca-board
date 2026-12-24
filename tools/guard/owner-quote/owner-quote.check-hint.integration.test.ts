/** 手动预查拦下、内容里又夹着像文件路径的片段时，标准错误多一句固定提示。原话、路径全是现造的。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runOwnerQuoteCli } from "./owner-quote.ts";

const HINT = "整段都是公开文件路径的，推送时可能会放过，以推送那次为准\n";
const SENTENCE = "每次发布之前都必须把全部自动化检查跑通并且确认没有漏掉任何一条测试";
const LIST = "kit/depot/amber/intake-ledger.ts\nkit/depot/birch/intake-ledger.ts";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orca-owner-quote-hint-"));
  const transcript = join(dir, "home", ".claude", "projects", "-repo", "s1.jsonl");
  mkdirSync(dirname(transcript), { recursive: true });
  const lines = [SENTENCE, LIST].map((content) => JSON.stringify({ type: "user", message: { role: "user", content } }));
  writeFileSync(transcript, `${lines.join("\n")}\n`);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function check(text: string): Promise<{ readonly code: number; readonly stderr: string }> {
  let stderr = "";
  const code = await runOwnerQuoteCli({
    argv: ["check"],
    cwd: dir,
    env: {
      HOME: join(dir, "home"),
      XDG_DATA_HOME: join(dir, "xdg-data"),
      XDG_CACHE_HOME: join(dir, "xdg-cache"),
      XDG_CONFIG_HOME: join(dir, "xdg-config"),
    },
    readStdin: () => Promise.resolve(Buffer.from(text, "utf8")),
    writeStdout: () => undefined,
    writeStderr: (s) => { stderr += s; },
  });
  return { code, stderr };
}

describe("手动预查的路径提示", () => {
  it("拦下且夹着路径：打这一句，不带内容和位置", async () => {
    expect(await check(LIST)).toEqual({ code: 1, stderr: HINT });
  });

  it.each([
    ["拦下但没有像路径的片段", SENTENCE, 1],
    ["夹着路径但没拦下", "see kit/depot/cedar/unrelated.ts", 0],
  ])("%s：标准错误照旧为空", async (label, text, code) => {
    expect(await check(text), label).toEqual({ code, stderr: "" });
  });
});
