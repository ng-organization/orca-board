import { relative, resolve } from "node:path";
import { createOrcaRule } from "../core/rule-creator.ts";

type MessageId = "noChineseInSource";

const HAN_CHAR_PATTERN = /\p{Script=Han}/u;
const ZH_CN_DICT_PREFIX = "packages/i18n/zh-CN/";

function isZhCnDictionaryFile(filename: string, cwd: string): boolean {
  const normalizedRel = relative(cwd, resolve(cwd, filename)).replaceAll("\\", "/");
  return normalizedRel.startsWith(ZH_CN_DICT_PREFIX);
}

export const noChineseInSourceRule = createOrcaRule<[], MessageId>({
  name: "no-chinese-in-source",
  meta: {
    type: "problem",
    defaultOptions: [],
    docs: {
      description:
        "禁止在词典（packages/i18n/）和测试以外的产品源码字符串与 JSX 文本中出现中文字符",
    },
    schema: [],
    messages: {
      noChineseInSource:
        "禁止在词典和测试以外的产品源码中直接写中文文字。请把面向使用者的文案放进 packages/i18n/zh-CN/ 与 packages/i18n/en/，并通过 @orca-board/i18n 的翻译函数获取（见 docs/adr/0012-code-standards-layout-docs.md）。",
    },
  },
  create(context) {
    if (isZhCnDictionaryFile(context.filename, context.cwd)) {
      return {};
    }
    return {
      Literal(node) {
        if (typeof node.value === "string" && HAN_CHAR_PATTERN.test(node.value)) {
          context.report({ node, messageId: "noChineseInSource" });
        }
      },
      TemplateLiteral(node) {
        const hasChinese = node.quasis.some((quasi) =>
          HAN_CHAR_PATTERN.test(quasi.value.cooked ?? quasi.value.raw),
        );
        if (hasChinese) {
          context.report({ node, messageId: "noChineseInSource" });
        }
      },
      JSXText(node) {
        if (HAN_CHAR_PATTERN.test(node.value)) {
          context.report({ node, messageId: "noChineseInSource" });
        }
      },
    };
  },
});
