import type { ReactElement } from "react";
import { useTerminalKeyboardOpen } from "../../terminals/input/use-terminal-keyboard-open.ts";
import { SidebarBottomEntries, type SidebarBottomEntriesProps } from "../shell/SidebarBottomEntries.tsx";

/**
 * 手机页面里的那条底栏，整个看板只放这一处，换页不拆，焦点才留得在「更多」上。
 * 底部安全区由它让，上面的内容不再让（见 styles.css 的 .board-phone-bar）。手机键盘弹起时整条收起，连同让出的安全区。
 */
export function PhoneBottomBar(props: Omit<SidebarBottomEntriesProps, "layout" | "className">): ReactElement {
  const isKeyboardOpen = useTerminalKeyboardOpen();
  return <div className="board-phone-bar">{isKeyboardOpen ? null : <SidebarBottomEntries {...props} layout="phone" />}</div>;
}
