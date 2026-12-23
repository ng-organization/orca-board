import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadContractPartModules } from "./part-modules.node.ts";

let srcDir = "";

beforeEach(async () => {
  srcDir = await mkdtemp(join(tmpdir(), "orca-part-modules-"));
  await writeFile(join(srcDir, "package.json"), `{"type":"module"}`, "utf8");
  await mkdir(join(srcDir, "agents"));
});

afterEach(async () => {
  await rm(srcDir, { recursive: true, force: true });
});

it("小文件自己加载失败：报错写明是哪一份和原来的原因", async () => {
  await writeFile(join(srcDir, "agents/broken.part.ts"), `throw new Error("boom");\n`, "utf8");
  expect(() => loadContractPartModules(srcDir)).toThrow("Failed to load contract part agents/broken.part.ts: boom");
});

it("小文件用了顶层 await：当场报错写明是哪一份，不会悄悄漏掉", async () => {
  await writeFile(join(srcDir, "agents/waits.part.ts"), "await Promise.resolve();\nexport const part = {};\n", "utf8");
  expect(() => loadContractPartModules(srcDir)).toThrow("agents/waits.part.ts");
});
