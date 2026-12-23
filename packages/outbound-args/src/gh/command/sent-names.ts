import type { GhFileRefItem, GhInlineTextItem, GhSentNameItem } from "../rules/rules.ts";

// 名字取自哪里，按真 gh（cli/cli v2.105.0）源码核对过：
// - release 附件：pkg/cmd/release/shared/upload.go，`name` 取 os.Stat(路径).Name()，按第一个 `#`（不在开头）拆显示名；
// - gist create / gist edit --add：pkg/cmd/gist/{create,edit}，文件名取 filepath.Base(路径)；
// - --attach：internal/attachments/client.go，`name` 取 filepath.Base(路径)，`#` 的拆法见 flags.go 的 SplitFileArg。
// 三处都只发路径最后一段，目录不发。

interface ParsedFileArg {
  readonly pathText: string;
  /** `#` 后面的显示名或说明，没有就是空串。 */
  readonly suffixText: string;
}

/** gh 只认不在开头的 `#`；以 `#` 开头的整段都是路径。 */
function splitFileArg(arg: string): ParsedFileArg {
  const hashIdx = arg.indexOf("#", 1);
  return hashIdx === -1
    ? { pathText: arg, suffixText: "" }
    : { pathText: arg.slice(0, hashIdx), suffixText: arg.slice(hashIdx + 1) };
}

/** release 附件只看第一个 `#`，它在开头时后面的 `#` 也不再拆。 */
function splitReleaseAssetArg(arg: string): ParsedFileArg {
  return arg.startsWith("#") ? { pathText: arg, suffixText: "" } : splitFileArg(arg);
}

/** `--attach` 有多种拆法时 gh 选磁盘上存在的最长路径，这里列出比第一个 `#` 更长的那几种。 */
function longerAttachPaths(arg: string): readonly string[] {
  const paths: string[] = [];
  const first = arg.indexOf("#", 1);
  if (first === -1) return paths;
  for (let idx = arg.indexOf("#", first + 1); idx !== -1; idx = arg.indexOf("#", idx + 1)) {
    paths.push(arg.slice(0, idx));
  }
  paths.push(arg);
  return paths;
}

/** gh 自己会展开的通配符（Go filepath.Glob 在类 Unix 系统上认的几个字符）。 */
export function globPart(pathText: string): Pick<GhFileRefItem, "expandsGlob"> {
  return /[*?[\\]/u.test(pathText) ? { expandsGlob: true } : {};
}

export function pushSentFileName(sentNames: GhSentNameItem[], pathText: string): void {
  const text = pathText.split("/").findLast((segment) => segment.length > 0) ?? "";
  if (text.length > 0) sentNames.push({ kind: "file_name", text });
}

export function pushSentTagName(sentNames: GhSentNameItem[], text: string | undefined): void {
  if (text !== undefined && text.length > 0) sentNames.push({ kind: "tag_name", text });
}

export function sentNamesPart(
  sentNames: readonly GhSentNameItem[],
): { readonly sentNames?: readonly GhSentNameItem[] } {
  return sentNames.length > 0 ? { sentNames } : {};
}

interface FileArgSink {
  readonly inlineTexts: GhInlineTextItem[];
  readonly fileRefs: GhFileRefItem[];
  readonly sentNames: GhSentNameItem[];
}

/** 记下一个 `--attach` 的值；返回有没有东西要发。 */
export function recordAttachArg(arg: string, sink: FileArgSink): boolean {
  const { pathText, suffixText } = splitFileArg(arg);
  if (pathText.length > 0) {
    const longerPathTexts = longerAttachPaths(arg);
    sink.fileRefs.push({
      kind: "attach_file", label: "--attach", pathText,
      ...(longerPathTexts.length > 0 ? { longerPathTexts } : {}),
    });
    pushSentFileName(sink.sentNames, pathText);
  }
  if (suffixText.length > 0) sink.inlineTexts.push({ kind: "attach_alt", label: "--attach alt", text: suffixText });
  return arg.length > 0;
}

/** 记下一个 release 附件参数；返回有没有东西要发。 */
export function recordReleaseAssetArg(arg: string, sink: FileArgSink): boolean {
  const { pathText, suffixText } = splitReleaseAssetArg(arg);
  if (pathText.length > 0) {
    // 带 `#` 的附件 gh 不展开通配符。
    const glob = arg.includes("#") ? {} : globPart(pathText);
    sink.fileRefs.push({ kind: "release_asset", label: "release asset", pathText, ...glob });
    pushSentFileName(sink.sentNames, pathText);
  }
  if (suffixText.length > 0) {
    sink.inlineTexts.push({ kind: "release_asset_label", label: "release asset label", text: suffixText });
  }
  return arg.length > 0;
}
