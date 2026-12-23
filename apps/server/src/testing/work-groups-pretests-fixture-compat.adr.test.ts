// 验收测试（标准 7）：ADR 0024 里「一字没改」那句只补注共享夹具的新规则，原文一个字不动。只读文件。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const ADR = resolve(import.meta.dirname, "../../../../docs/adr/0024-thin-layer-and-team-on-herdr-core.md");
/** 原句按标点拆成几段，补注插在段与段之间也认。 */
const ORIGINAL = [
  "判之前，命令先核对预写测试的每个文件在 PR 头上一字没改",
  "（现在开发用的 `check-tests` 就是这么做的），改了就不过。",
  "过了由负责人合入：合之前自己核 CI 全绿",
] as const;

it("标准 7：ADR 0024 原句还在，并补注了共享夹具允许兼容扩展、测试文件仍一字不许改", () => {
  const lines = readFileSync(ADR, "utf8").split("\n");
  const at = lines.findIndex((line) => line.includes(ORIGINAL[0]));
  const line = lines[at] ?? "";
  expect(ORIGINAL.filter((part) => !line.includes(part)), "被改掉的原文").toEqual([]);
  const note = `${line}\n${lines[at + 1] ?? ""}`;
  expect(note, "补注写在这句里或紧接着的下一行").toMatch(/夹具/u);
  expect(note).toMatch(/兼容/u);
});
