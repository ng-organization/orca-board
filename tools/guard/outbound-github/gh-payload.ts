import { isAbsolute, resolve } from "node:path";
import { decodeOutboundTextCandidates } from "@orca-board/leak-scan";
import { formatPathForDisplay } from "../git-push/shim-config.ts";
import { formatUnknownError } from "../../guard-shared.ts";
import type { OutboundCommandPlan } from "./gh-args.ts";
import type { OutboundTextPart } from "./gh-exec.ts";

export interface OutboundPayloadDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly cwd: string;
  readonly readStdinBytes: () => Promise<Buffer>;
  readonly readFileBytes: (filePath: string) => Promise<Buffer>;
  readonly readGitFillMessages?: (baseBranch?: string, headBranch?: string) => Promise<string>;
}

function pushDecodedCandidates(parts: OutboundTextPart[], label: string, bytes: Uint8Array): void {
  for (const candidate of decodeOutboundTextCandidates(bytes)) {
    parts.push({ label, text: candidate });
  }
}

export async function collectOutboundParts(
  plan: OutboundCommandPlan,
  deps: OutboundPayloadDeps,
): Promise<
  | { readonly ok: true; readonly parts: readonly OutboundTextPart[]; readonly stdinBytes: Buffer | null }
  | { readonly ok: false; readonly reason: string }
> {
  const parts: OutboundTextPart[] = plan.inlineTexts.map((item) => ({ label: item.label, text: item.text }));

  for (const ref of plan.fileRefs) {
    const resolvedPath = isAbsolute(ref.pathText) ? ref.pathText : resolve(deps.cwd, ref.pathText);
    const displayPath = formatPathForDisplay(ref.pathText, deps.env, deps.homeDir);
    try {
      pushDecodedCandidates(parts, `引用文件 ${displayPath}`, await deps.readFileBytes(resolvedPath));
    } catch (err: unknown) {
      return {
        ok: false,
        reason: `已拦下 ${plan.summary}：无法读取引用文件 ${displayPath}（${formatUnknownError(err)}），不能查就不发。`,
      };
    }
  }

  let stdinBytes: Buffer | null = null;
  if (plan.readsStdin) {
    try {
      stdinBytes = await deps.readStdinBytes();
    } catch (err: unknown) {
      return {
        ok: false,
        reason: `已拦下 ${plan.summary}：无法读取标准输入（${formatUnknownError(err)}），不能查就不发。`,
      };
    }
    pushDecodedCandidates(parts, "标准输入 (-)", stdinBytes);
  }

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
  return { ok: true, parts, stdinBytes };
}
