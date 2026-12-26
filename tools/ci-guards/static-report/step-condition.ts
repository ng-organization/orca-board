// 给只读 ci.yml、不起子进程的单元测试用：判一个步骤条件是不是按触发情形挑着跑。

/** 条件里只许出现这几种：前面红了也跑、没被取消、某个前面的步骤成功了。 */
const ALLOWED_CLAUSE_RE = /^(?:always\(\)|!\s*cancelled\(\)|steps\.[\w-]+\.outcome\s*==\s*'success')$/u;

/**
 * 步骤条件没按触发情形挑着跑：没写，或只由上面几种用 && 连成；failure()、env、写死的假都不算。
 * 真跑不跑、红了还跑不跑，由同目录的 static-report 验收测试逐步走一遍来核。
 */
export function ignoresTrigger(condition: string | boolean | number | undefined): boolean {
  if (typeof condition !== "string") return condition === undefined || condition === true;
  const inner = /^\s*\$\{\{([\s\S]*)\}\}\s*$/u.exec(condition)?.[1] ?? condition;
  return inner.split("&&").every((clause) => ALLOWED_CLAUSE_RE.test(clause.trim()));
}
