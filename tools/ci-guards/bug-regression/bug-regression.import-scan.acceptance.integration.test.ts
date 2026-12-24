// #1696 验收打回：依赖检查用 TypeScript 的词法扫描（ts.preProcessFile）数每个文件引了什么。
// 这个目录的源码里不能有会被它认成引入语句的字符串或正则，否则全仓依赖扫描那条 e2e 会红。
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const MODULE_SPECIFIER = /^(?:\.{1,2}\/|node:|@?[a-z])/u;

it("#1696 验收打回：回放检查的源码里，词法扫描认出来的每个引入都是真的模块名", () => {
  const bogus = readdirSync(import.meta.dirname)
    .filter((name) => name.endsWith(".ts"))
    .flatMap((name) =>
      ts
        .preProcessFile(readFileSync(join(import.meta.dirname, name), "utf8"), true, true)
        .importedFiles.filter((imported) => !MODULE_SPECIFIER.test(imported.fileName))
        .map((imported) => `${name} → ${imported.fileName}`),
    );
  expect(bogus).toEqual([]);
});
