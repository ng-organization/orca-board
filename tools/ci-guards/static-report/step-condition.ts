// 给只读 ci.yml、不起子进程的单元测试用：判一个步骤条件是不是按触发情形挑着跑。

/**
 * 步骤条件没按触发情形挑着跑：没写，或只看前面步骤的结果。真跑不跑、红了还跑不跑，
 * 由 同目录的 static-report 验收测试逐步走一遍来核。
 */
export function ignoresTrigger(condition: string | boolean | number | undefined): boolean {
  if (typeof condition !== "string") return condition === undefined || condition === true;
  return !/\b(?:github|needs|vars|inputs|matrix|runner|secrets)\s*[.[]/iu.test(condition);
}
