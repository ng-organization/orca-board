// 验收夹具：Claude Code 启动时会停住的几种框，照 2.1.356 真起一次抓下来的画面画（隔离主目录、没登录），只把目录换掉。
//
// 真起时查到的，下面照着来：
// - 框是选项菜单，光标默认停在「No」；上下键移光标，回车选中。选中「No」程序就退出。
// - 不是仓库的目录、仓库的根目录：标题 Trust this folder?，屏上是这个目录。
// - 仓库的子目录：标题 Trust this repository?，屏上是仓库根，不是起的那个目录。
// - git 分出来的工作目录：标题 Trust this repository?，屏上是主仓库，下一行 Opened from 才是起的那个目录。
// - 主目录本身是仓库、在它的子目录里起：标题和选项都多出 home folder，范围更大。
// - 直接在主目录里起：标题还是 Trust this folder?，多一行说这是主目录。
// - 目录一行放不下就折行：左边多一道竖线，够不到空格就从字中间断开。
// - 信任框上它自己报 blocked + permission；加目录、问密钥这两个框上它什么都不报（status 是 null）。
// 屏幕文字只用英文（后台源码不许有中文字面量）。
import type { HerdrStatus } from "../adapters/herdr-types.ts";

const COLUMNS = 200;
const TRUST_STATUS: HerdrStatus = { state: "blocked", app: "claude-code", kind: "permission", msg: "trust this folder" };

export interface Dialog {
  /** 光标上方的全部文字行。 */
  readonly head: readonly string[];
  readonly options: readonly string[];
  /** 选项从上到下第几个是同意。 */
  readonly consent: number;
  readonly initialCursor: number;
  readonly foot: string;
  /** 停在框上时程序自己报的状态；null 就是没报。 */
  readonly status: HerdrStatus | null;
}

export function renderDialog(dialog: Dialog, cursor: number): string {
  const options = dialog.options.map((label, index) => ` ${index === cursor ? "❯" : " "} ${label}`);
  return ["", ...dialog.head, "", ...options, "", dialog.foot].join("\n");
}

/** 折行：先在空格处断，一个词比一行还长就从中间断开（跟真画面一致）。 */
function wrapPath(path: string, width: number): readonly string[] {
  const rows: string[] = [];
  let row = "";
  for (const word of path.split(" ")) {
    const joined = row.length === 0 ? word : `${row} ${word}`;
    if (joined.length <= width) {
      row = joined;
      continue;
    }
    if (row.length > 0) rows.push(row);
    row = word;
    while (row.length > width) {
      rows.push(row.slice(0, width));
      row = row.slice(width);
    }
  }
  return [...rows, row];
}

function pathRows(path: string, columns: number): readonly string[] {
  if (path.length + 2 <= columns) return [` ${path}`];
  return wrapPath(path, columns - 4).map((row) => ` │ ${row}`);
}

export interface TrustDialogOptions {
  /** 屏上显示的目录。 */
  readonly directory: string;
  /** Opened from 那一行；不给就没有这一行。 */
  readonly openedFrom?: string;
  readonly scope?: "folder" | "repository" | "repository and home";
  /** 屏上的目录就是主目录，多一行说明。 */
  readonly isHome?: boolean;
  readonly columns?: number;
  /** 框上面还留着的几行旧输出。 */
  readonly above?: readonly string[];
}

const TRUST_WORDS = {
  folder: { title: "Trust this folder?", consent: "Yes, I trust this folder" },
  repository: { title: "Trust this repository?", consent: "Yes, I trust this repository" },
  "repository and home": { title: "Trust this repository and your home folder?", consent: "Yes, I trust this repository and my home folder" },
} as const;

export function trustDialog(options: TrustDialogOptions): Dialog {
  const { directory, openedFrom, scope = "folder", isHome = false, columns = COLUMNS, above = [] } = options;
  return {
    head: [
      ...above, "─".repeat(columns), ` ${TRUST_WORDS[scope].title}`, "", ...pathRows(directory, columns),
      ...(openedFrom !== undefined ? [` Opened from ${openedFrom}`] : []), "",
      ...(isHome ? [" This is your home folder, so Yes lasts for this session only."] : []), " Files here can run code without asking. Learn more",
    ],
    options: ["No, exit", TRUST_WORDS[scope].consent],
    consent: 1, initialCursor: 0, foot: " enter to confirm · esc to cancel", status: TRUST_STATUS,
  };
}

/** 问要不要加一个工作目录以外的目录。 */
export function addDirectoryDialog(directory: string, above: readonly string[] = []): Dialog {
  return {
    head: [
      ...above, "─".repeat(COLUMNS), " Adding a new directory:", "", ` ${directory}`, "",
      " This session hasn't worked here before. Is this a directory you created or one you trust?",
      " Claude Code'll be able to read, edit, and execute files here.", "", " Learn more",
    ],
    options: ["No, start without it", "Yes, add it"],
    consent: 1, initialCursor: 0, foot: " enter to confirm · esc to exit", status: null,
  };
}

/** 发现环境里有密钥时问用不用；屏上带着密钥的一截。 */
export function apiKeyDialog(shownKey: string, above: readonly string[] = []): Dialog {
  return {
    head: [
      ...above, "─".repeat(COLUMNS), "  Detected a custom API key in your environment", "", `  ANTHROPIC_API_KEY: ${shownKey}`, "",
      "  Do you want to use this API key?",
    ],
    options: ["Yes", "No (recommended)"],
    consent: 0, initialCursor: 1, foot: "  enter to confirm · esc to cancel", status: null,
  };
}
