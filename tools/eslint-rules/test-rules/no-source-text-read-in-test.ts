import { AST_NODE_TYPES, type TSESTree } from "@typescript-eslint/utils";
import { getStaticMemberName } from "../core/ast-nodes.ts";
import { createOrcaRule } from "../core/rule-creator.ts";
import { PathReader, toModuleExport } from "./path-shapes.ts";
import { createOriginTracer, type OriginTracer, type ValueOrigin } from "./value-origins.ts";

type MessageId = "noSourceTextReadInTest";

const FILE_READS: ReadonlySet<string> = new Set([
  "fs.readFile",
  "fs.readFileSync",
  "fs.promises.readFile",
  "fs/promises.readFile",
]);

function isFileReadExport(origin: ValueOrigin): boolean {
  const exported = toModuleExport(origin);
  return exported !== null && FILE_READS.has([exported.module, ...exported.path].join("."));
}

function isFileReadOrigin(origin: ValueOrigin, trace: OriginTracer): boolean {
  if (isFileReadExport(origin)) return true;
  const { node, keys } = origin;
  // promisify(readFile)：包了一层还是读文件。
  if (node.type !== AST_NODE_TYPES.CallExpression || keys.length > 0) return false;
  const [wrapped] = node.arguments;
  const isPromisify = trace(node.callee).some((callee) => {
    const helper = toModuleExport(callee);
    return helper !== null && helper.module === "util" && helper.path.join(".") === "promisify";
  });
  return isPromisify && wrapped !== undefined && trace(wrapped).some(isFileReadExport);
}

function isFileReadCallee(callee: TSESTree.Expression, trace: OriginTracer): boolean {
  const origins = trace(callee);
  if (origins.some((origin) => isFileReadOrigin(origin, trace))) return true;
  // 看不出对象从哪来、但方法就叫 readFileSync：这名字只有 fs 有，按读文件算。
  if (callee.type !== AST_NODE_TYPES.MemberExpression || getStaticMemberName(callee) !== "readFileSync") return false;
  return origins.some((origin) => origin.keys.includes("readFileSync"));
}

export const noSourceTextReadInTestRule = createOrcaRule<[], MessageId>({
  name: "no-source-text-read-in-test",
  meta: {
    type: "problem",
    defaultOptions: [],
    docs: {
      description: "禁止测试和测试夹具把仓库里的 .ts、.tsx 源码当文本读进来比对",
    },
    schema: [],
    messages: {
      noSourceTextReadInTest:
        "测试不准读仓库里的 .ts / .tsx 源码文本来断言（也包括看不出读的是不是源码的写法）：这种测试只锁住字面写法，行为坏了照样过。请改测外部行为：导入被测模块调用它，断言返回值、输出或界面；要守代码写法的，改成 tools/eslint-rules/ 里的规则。读的其实是 .json、.css 等文件时，把带扩展名的文件名直接写进路径，列目录的在 .filter、.find 里写明 endsWith(\".md\") 这样的条件；读测试自己造的文件时，路径从 mkdtemp、tmpdir 拼起，而且临时目录要在本文件里建，由导入的函数建好的认不出来（见 docs/adr/0012-code-standards-layout-docs.md）。",
    },
  },
  create(context) {
    const { scopeManager } = context.sourceCode;
    if (scopeManager === null) throw new Error("no-source-text-read-in-test 需要解析器给出作用域信息");
    const trace = createOriginTracer(scopeManager);
    const paths = new PathReader(trace);
    return {
      CallExpression(node) {
        const [target] = node.arguments;
        if (target === undefined || !isFileReadCallee(node.callee, trace)) return;
        const isSource = target.type === AST_NODE_TYPES.SpreadElement || paths.mayPointToRepoSource(target);
        if (isSource) context.report({ node, messageId: "noSourceTextReadInTest" });
      },
    };
  },
});
