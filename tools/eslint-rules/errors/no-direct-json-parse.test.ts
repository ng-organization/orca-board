import { noDirectJsonParseRule } from "./no-direct-json-parse.ts";
import { runOrcaRuleTest } from "../../testing/fixtures/rule-tester.ts";

runOrcaRuleTest({
  ruleName: "no-direct-json-parse",
  rule: noDirectJsonParseRule,
  origin: "#46：建这批规则的单",
  taught: {
    noDirectJsonParse: [
      {
        inMessage: "从 @orca-board/contract 导入 parseJson(raw, schema)",
        inValid: 'import { parseJson } from "@orca-board/contract"; parseJson(raw, Schema);',
      },
    ],
  },
  valid: [
    'import { parseJson } from "@orca-board/contract"; parseJson(raw, Schema);',
    "JSON.stringify(value);",
    "customParser.parse(raw);",
    "const { stringify } = JSON;",
  ],
  invalid: [
    {
      code: "const data = JSON.parse(raw);",
      errors: [{ messageId: "noDirectJsonParse" }],
    },
    {
      code: 'const data = JSON["parse"](raw);',
      errors: [{ messageId: "noDirectJsonParse" }],
    },
    {
      code: "const data = JSON[`parse`](raw);",
      errors: [{ messageId: "noDirectJsonParse" }],
    },
    {
      code: "const data = globalThis.JSON.parse(raw);",
      errors: [{ messageId: "noDirectJsonParse" }],
    },
    {
      code: "const data = window.JSON.parse(raw);",
      errors: [{ messageId: "noDirectJsonParse" }],
    },
    {
      code: "const fn = JSON.parse;",
      errors: [{ messageId: "noDirectJsonParse" }],
    },
    {
      code: "const { parse } = JSON;",
      errors: [{ messageId: "noDirectJsonParse" }],
    },
    {
      code: "const { parse: parseRaw } = globalThis.JSON;",
      errors: [{ messageId: "noDirectJsonParse" }],
    },
  ],
});
