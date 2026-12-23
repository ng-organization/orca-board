// 真起 Claude Code 2.1.356 抓下来的信任框画面和它自己报的状态。只把路径换成等长的假路径，
// 折行位置、空行、横线和缩进都照真的留；名字沿用抓画面时的编号。
import type { HerdrStatus } from "../adapters/herdr-types.ts";

/** 每一张都这么报，仓库那种也说 folder。 */
export const TRUST_SCREEN_STATUS: HerdrStatus = { app: "claude-code", kind: "permission", msg: "trust this folder", state: "blocked" };

const FOLDER = { title: "Trust this folder?", consent: "Yes, I trust this folder" } as const;
const REPOSITORY = { title: "Trust this repository?", consent: "Yes, I trust this repository" } as const;

interface TrustDialog {
  readonly title: string;
  readonly consent: string;
}

function trustScreen(width: number, { title, consent }: TrustDialog, pathLines: readonly string[], notes: readonly string[] = []): string {
  return [
    "", "─".repeat(width), ` ${title}`, "", ...pathLines.map((line) => ` ${line}`), "",
    ...[...notes, "Files here can run code without asking. Learn more"].map((line) => ` ${line}`), "",
    " ❯ No, exit", `   ${consent}`, "", " enter to confirm · esc to cancel", "",
  ].join("\n");
}

/** 普通目录、仓库、仓库里另分出来的工作目录：可以自动确认。 */
export const CONFIRMABLE_TRUST_SCREENS = {
  /** 不是仓库的目录。 */
  cap1: trustScreen(200, FOLDER, ["/work/demo-projects-01/plain/new-folder"]),
  /** 仓库的子目录，屏上写的是仓库根。 */
  cap3: trustScreen(200, REPOSITORY, ["/work/demo-projects-01/repo"]),
  /** 60 列窄屏，长路径折成三行。 */
  nar60: trustScreen(60, FOLDER, [
    "│ /work/demo-projects-01/very-long-directory-name-for-wrap", "│ ping/another-long-directory-segment/demo-board-feature-f", "│ irst-trust-1",
  ]),
  /** 60 列窄屏，路径带空格。 */
  spc60: trustScreen(60, FOLDER, ["│ /work/demo-projects-01/with space dir/and some more", "│ words/in the path so it wraps/repo-1"]),
  /** git 分出来的工作目录。 */
  wt: trustScreen(200, REPOSITORY, ["/work/demo-projects-01/main", "Opened from /work/demo-projects-01/wt-1"]),
  /** 分出来的工作目录里的子目录。 */
  wtsub: trustScreen(200, REPOSITORY, ["/work/demo-projects-01/main", "Opened from /work/demo-projects-01/wt-1/apps"]),
} as const;

/** 点同意等于信任整个主目录：只能由人来看。 */
export const HOME_TRUST_SCREENS = {
  /** 就在主目录里起。 */
  homeroot: trustScreen(200, FOLDER, ["/work/tester-profile"], ["This is your home folder, so Yes lasts for this session only."]),
  /** 主目录本身是仓库，在它的子目录里起。 */
  homesub: trustScreen(
    200, { title: "Trust this repository and your home folder?", consent: "Yes, I trust this repository and my home folder" },
    ["/work/tester-profile", "Opened from /work/tester-profile/sub/deep"],
  ),
} as const;
