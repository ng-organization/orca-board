import { mergeClassNames } from "../../shared/shell/class-names.ts";
import type { BottomNavLayout } from "./bottom-nav-entry.ts";

const BUTTON_BASE_CLASS =
  "inline-flex flex-auto cursor-pointer items-center justify-center rounded-md border-0 bg-transparent px-1 text-caption leading-tight font-medium whitespace-nowrap focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent";
// 手机：四格等宽；哪一格的字装不下（窄抽屉里英文的 Conversations）就按字宽给它，其余平分。件数不占位置，所以不随件数变。
const BUTTON_LAYOUT_CLASS: Readonly<Record<BottomNavLayout, string>> = {
  phone: "relative min-h-11 min-w-fit flex-1 flex-col gap-0.5",
  desktop: "h-full gap-1.5 hover:bg-bg-raised-hover",
};
const ICON_LAYOUT_CLASS: Readonly<Record<BottomNavLayout, string>> = { phone: "size-5", desktop: "size-4" };

export function bottomNavButtonClass(layout: BottomNavLayout, active: boolean): string {
  return mergeClassNames(BUTTON_BASE_CLASS, BUTTON_LAYOUT_CLASS[layout], active ? "text-accent" : "text-text-secondary");
}

export function bottomNavIconClass(layout: BottomNavLayout): string {
  return ICON_LAYOUT_CLASS[layout];
}
