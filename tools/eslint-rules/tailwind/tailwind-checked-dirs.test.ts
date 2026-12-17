import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readBoardTailwindCheckedGlobs } from "./tailwind-checked-dirs.ts";

const TMP_PREFIX = join(tmpdir(), "orca-tailwind-checked-dirs-");

async function withManifest<T>(rawContent: string, run: (file: string) => T): Promise<T> {
  const dir = await mkdtemp(TMP_PREFIX);
  try {
    const file = join(dir, "tailwind-checked-dirs.json");
    await writeFile(file, rawContent, "utf8");
    return run(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("readBoardTailwindCheckedGlobs 清单解析与校验", () => {
  it("空清单返回空数组，非空清单映射为 apps/board/src/<dir>/**/*.{ts,tsx}", async () => {
    expect(await withManifest("[]\n", readBoardTailwindCheckedGlobs)).toEqual([]);
    expect(
      await withManifest('["questions", "conversation/messages"]\n', readBoardTailwindCheckedGlobs),
    ).toEqual([
      "apps/board/src/questions/**/*.{ts,tsx}",
      "apps/board/src/conversation/messages/**/*.{ts,tsx}",
    ]);
  });

  it("拒绝路径穿越、绝对路径、空项与重复目录", async () => {
    for (const invalid of [
      '[""]',
      '["../server"]',
      '["/abs"]',
      '["agents\\\\sub"]',
      '["agents", "agents"]',
    ]) {
      await expect(withManifest(invalid, readBoardTailwindCheckedGlobs)).rejects.toThrow();
    }
  });
});
