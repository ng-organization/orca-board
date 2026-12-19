import { ESLintUtils } from "@typescript-eslint/utils";

const RULE_DOC_BASE =
  "https://github.com/ng-organization/orca-board/blob/main/docs/adr/0012-code-standards-layout-docs.md";

export const createOrcaRule = ESLintUtils.RuleCreator(
  (ruleName) => `${RULE_DOC_BASE}#${ruleName}`,
);
