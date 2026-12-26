import { mergeClassNames } from "../../shared/shell/class-names.ts";
import type { BottomNavLayout } from "./bottom-nav-entry.ts";

const BUTTON_BASE_CLASS =
  "inline-flex flex-auto cursor-pointer items-center justify-center rounded-md border-0 bg-transparent px-1 text-caption leading-tight font-medium whitespace-nowrap focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent";
// flex-auto 按字宽打底、平分剩下的：等宽会截掉英文的 Conversations。
const BUTTON_LAYOUT_CLASS: Readonly<Record<BottomNavLayout, string>> = {
  phone: "min-h-11 min-w-11 flex-col justify-end gap-0.5 py-1",
  desktop: "h-full gap-1.5 hover:bg-bg-raised-hover",
};
const ICON_LAYOUT_CLASS: Readonly<Record<BottomNavLayout, string>> = { phone: "size-5", desktop: "size-4" };

export function bottomNavButtonClass(layout: BottomNavLayout, active: boolean): string {
  return mergeClassNames(BUTTON_BASE_CLASS, BUTTON_LAYOUT_CLASS[layout], active ? "text-accent" : "text-text-secondary");
}

export function bottomNavIconClass(layout: BottomNavLayout): string {
  return ICON_LAYOUT_CLASS[layout];
}
