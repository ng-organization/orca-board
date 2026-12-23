import { fstat, stat } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";
import { decodeOutboundTextCandidates, getErrorCode } from "@orca-board/leak-scan";
import { formatPathForDisplay } from "../git-push/shim-config.ts";
import { formatUnknownError } from "../../guard-shared.ts";
import type { OutboundCommandPlan } from "./gh-args.ts";
import type { OutboundTextPart } from "./gh-exec.ts";

export interface OutboundPayloadDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly cwd: string;
  readonly stdinIsTTY: boolean;
  readonly readStdinBytes: () => Promise<Buffer>;
  readonly readFileBytes: (filePath: string) => Promise<Buffer>;
  readonly readGitFillMessages?: (baseBranch?: string, headBranch?: string) => Promise<string>;
}

type FileRef = OutboundCommandPlan["fileRefs"][number];

function pushDecodedCandidates(parts: OutboundTextPart[], part: Omit<OutboundTextPart, "text">, bytes: Uint8Array): void {
  for (const candidate of decodeOutboundTextCandidates(bytes)) {
    parts.push({ ...part, text: candidate });
  }
}

function resolveRefPath(pathText: string, deps: OutboundPayloadDeps): string {
  return isAbsolute(pathText) ? pathText : resolve(deps.cwd, pathText);
}

const MISSING_FILE_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "ENAMETOOLONG"]);

/** 只有确定不存在才算不存在；读不了、说不清的都当存在。 */
async function mayExist(pathText: string, deps: OutboundPayloadDeps): Promise<boolean> {
  try {
    await deps.readFileBytes(resolveRefPath(pathText, deps));
    return true;
  } catch (err: unknown) {
    return !MISSING_FILE_CODES.has(getErrorCode(err) ?? "");
  }
}

/** gh 实际发的可能不是我们读的那个文件时返回原因。提示不带路径：路径里可能就有不该露的内容。 */
async function findAmbiguousFileRef(ref: FileRef, where: string, deps: OutboundPayloadDeps): Promise<string | null> {
  if (ref.expandsGlob === true) {
    return `${where}的路径里有通配符，gh 会自己展开，不能确认发的是哪个文件。请逐个写出文件`;
  }
  for (const longer of ref.longerPathTexts ?? []) {
    if (await mayExist(longer, deps)) {
      return `${where}里的 # 有不止一种拆法，不能确认发的是哪个文件。请给文件换个不带 # 的名字`;
    }
  }
  return null;
}

async function collectFileParts(
  plan: OutboundCommandPlan,
  deps: OutboundPayloadDeps,
  parts: OutboundTextPart[],
): Promise<string | null> {
  const countByLabel = new Map<string, number>();
  for (const ref of plan.fileRefs) {
    const ordinal = (countByLabel.get(ref.label) ?? 0) + 1;
    countByLabel.set(ref.label, ordinal);
    const where = `引用文件（${ref.label}，第 ${String(ordinal)} 个）`;
    const ambiguous = await findAmbiguousFileRef(ref, where, deps);
    if (ambiguous !== null) return `已拦下 ${plan.summary}：${ambiguous}。`;
    const displayPath = formatPathForDisplay(ref.pathText, deps.env, deps.homeDir);
    try {
      const bytes = await deps.readFileBytes(resolveRefPath(ref.pathText, deps));
      pushDecodedCandidates(parts, { label: where, displayPath }, bytes);
    } catch (err: unknown) {
      // 系统报错的原文带着路径，只留错误码。
      return `已拦下 ${plan.summary}：无法读取引用文件（${ref.label}，第 ${String(ordinal)} 个；${getErrorCode(err) ?? "读取出错"}），不能查就不发。`;
    }
  }
  return null;
}

function buildSentNameParts(plan: OutboundCommandPlan): readonly OutboundTextPart[] {
  let fileCount = 0;
  return (plan.sentNames ?? []).map((item) => {
    if (item.kind === "tag_name") return { label: "标签名", text: item.text, isPath: true };
    fileCount += 1;
    return { label: `文件名（第 ${String(fileCount)} 个）`, text: item.text, isPath: true };
  });
}

const STDIN_FD = 0;
const statOfFd = promisify(fstat);
const statOfPath = promisify(stat);

/** 标准输入是不是就从这个文件重定向来的，`/dev/stdin` 这类写法也认得出。只认普通文件：管道、设备读过之后还可能来新内容。 */
async function isStdinFile(filePath: string): Promise<boolean> {
  try {
    const [input, file] = await Promise.all([statOfFd(STDIN_FD, { bigint: true }), statOfPath(filePath, { bigint: true })]);
    return input.isFile() && input.dev === file.dev && input.ino === file.ino;
  } catch (err: unknown) {
    const code = getErrorCode(err) ?? "读取出错";
    if (MISSING_FILE_CODES.has(code)) return false;
    // 系统报错的原文带着路径，只留错误码。
    throw new Error(code, { cause: err });
  }
}

/**
 * 命令不从标准输入读时，交给真 gh 什么：`null` 是原样接过去，空的就是空的。
 * 只有终端，和内容已经当引用文件查过的那个文件，才原样接过去；别的都没查过，给空的。
 */
async function resolveUnreadStdin(plan: OutboundCommandPlan, deps: OutboundPayloadDeps): Promise<Buffer | null> {
  if (deps.stdinIsTTY) return null;
  for (const ref of plan.fileRefs) {
    if (await isStdinFile(resolveRefPath(ref.pathText, deps))) return null;
  }
  return Buffer.alloc(0);
}

/** `stdinBytes` 是真 gh 该收到的标准输入，`null` 表示原样接过去。 */
export async function collectOutboundParts(
  plan: OutboundCommandPlan,
  deps: OutboundPayloadDeps,
): Promise<
  | { readonly ok: true; readonly parts: readonly OutboundTextPart[]; readonly stdinBytes: Buffer | null }
  | { readonly ok: false; readonly reason: string }
> {
  const parts: OutboundTextPart[] = plan.inlineTexts.map((item) => ({ label: item.label, text: item.text }));

  const fileDeny = await collectFileParts(plan, deps, parts);
  if (fileDeny !== null) return { ok: false, reason: fileDeny };

  let stdinBytes: Buffer | null;
  try {
    stdinBytes = plan.readsStdin ? await deps.readStdinBytes() : await resolveUnreadStdin(plan, deps);
  } catch (err: unknown) {
    return {
      ok: false,
      reason: `已拦下 ${plan.summary}：无法读取标准输入（${formatUnknownError(err)}），不能查就不发。`,
    };
  }
  if (stdinBytes !== null) pushDecodedCandidates(parts, { label: "标准输入 (-)" }, stdinBytes);

  if (plan.fillsFromGit === true) {
    if (deps.readGitFillMessages === undefined) {
      return {
        ok: false,
        reason: `已拦下 ${plan.summary}：使用了 --fill 但无法读取本地分支提交说明，不能查就不发。`,
      };
    }
    try {
      const fillText = await deps.readGitFillMessages(plan.baseBranch, plan.headBranch);
      if (fillText.length > 0) parts.push({ label: "--fill 提交说明", text: fillText });
    } catch (err: unknown) {
      return {
        ok: false,
        reason: `已拦下 ${plan.summary}：无法读取 --fill 对应的提交说明（${formatUnknownError(err)}），不能查就不发。`,
      };
    }
  }
  // 名字放在最后，不插进原来相邻的几段中间，免得拆散跨段的原话。
  parts.push(...buildSentNameParts(plan));
  return { ok: true, parts, stdinBytes };
}
