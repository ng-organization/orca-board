// 文档写明原话库的规矩：hc 外壳转来的不收；扣哪份 main、什么算原样、什么时候不扣。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

function sectionsOf(doc: string): readonly string[] {
  return readFileSync(resolve(import.meta.dirname, "../../..", doc), "utf8").split(/^(?=#{1,6}\s)/mu);
}

/** 同一句里既提到 hc 外壳、又说不收；只讲角色记号怎么认的句子不算。 */
function saysHcNotCollected(text: string): boolean {
  return text.split(/[。；;\n]/u).some(
    (s) => /<hc\b|<\/hc>|hc\s*(?:外壳|发信)/iu.test(s) && /不(?:收|进|算|计入|会进|会收|再收)|跳过|剔除|排除|丢弃|略过|忽略/u.test(s),
  );
}

it("docs/push-guard.md 讲原话库的那节写明 hc 外壳转来的消息不收", () => {
  const section = sectionsOf("docs/push-guard.md").filter((s) => /^## .*原话库/u.test(s));
  expect(section).toHaveLength(1);
  expect(section.map(saysHcNotCollected)).toEqual([true]);
});

it("判法自检：合理的写法都认，只讲角色记号怎么认的不算", () => {
  expect(
    [
      "交办人消息里成对的 `<hc …>…</hc>` 外壳整段不收进原话库，外壳之外的照收。",
      "别的终端经 herdr-core 转来、带 hc 外壳的消息不进原话库。",
      "整份对话都会跳过、不进原话库。第一条消息外层若包着 `<hc …>` 发信标记，认记号时先去掉开头的这类标记。",
    ].map(saysHcNotCollected),
  ).toEqual([true, true, false]);
});

it.each(["docs/push-guard.md", "docs/outbound-guard.md"])("%s 有一节写明扣哪份 main、只算已跟踪且不短于 20 个单位的、什么时候不扣", (doc) => {
  const section = sectionsOf(doc).filter((s) => /refs\/remotes\/[^\s`)]*\/main/u.test(s) && s.includes("已跟踪") && s.includes("20") && s.includes("不扣"));
  expect(section).not.toEqual([]);
});
