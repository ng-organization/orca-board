import { noTodoCommentRule } from "./no-todo-comment.ts";
import { runOrcaRuleTest } from "../../testing/fixtures/rule-tester.ts";

const SG_MARKER = ["STOP", "GAP"].join("");
const TODO_WORD = ["TO", "DO"].join("");
const FIXME_WORD = ["FIX", "ME"].join("");
const HACK_WORD = ["HA", "CK"].join("");
const XXX_WORD = ["XX", "X"].join("");

runOrcaRuleTest({
  ruleName: "no-todo-comment",
  rule: noTodoCommentRule,
  origin: "#46：建这批规则的单",
  taught: {
    noTodoComment: [
      { inMessage: "立刻按长期做法修完", inValid: "// 正常实现说明\nexport const x = 1;" },
      { inMessage: "开 GitHub 工单记着并删掉注释", inValid: "export const trackedInIssue = true;" },
      { inMessage: `${SG_MARKER}(#工单号)`, inValid: `// ${SG_MARKER}(#123)` },
    ],
  },
  valid: [
    "// 正常实现说明\nexport const x = 1;",
    "export const trackedInIssue = true;",
    `// ${SG_MARKER}(#123): 过渡做法，等外部接口就绪后拆除\nexport const y = 2;`,
    "/* photograph / hackathon / orthodoxy 等普通英文词不误报 */\nexport const z = 3;",
  ],
  invalid: [
    {
      code: `// ${TODO_WORD}: 以后再补校验\nexport const a = 1;`,
      errors: [{ messageId: "noTodoComment" }],
    },
    {
      code: `/* ${FIXME_WORD}(#42) 先凑合一下 */\nexport const b = 2;`,
      errors: [{ messageId: "noTodoComment" }],
    },
    {
      code: `// ${HACK_WORD}: 绕过超时\nexport const c = 3;`,
      errors: [{ messageId: "noTodoComment" }],
    },
    {
      code: `// ${XXX_WORD} 临时处理\nexport const d = 4;`,
      errors: [{ messageId: "noTodoComment" }],
    },
    {
      code: `// ${TODO_WORD.toLowerCase()} 小写也要拦\nexport const e = 5;`,
      errors: [{ messageId: "noTodoComment" }],
    },
    {
      code: `// ${TODO_WORD} ${SG_MARKER}(#123): 不允许混写\nexport const f = 6;`,
      errors: [{ messageId: "noTodoComment" }],
    },
  ],
});
