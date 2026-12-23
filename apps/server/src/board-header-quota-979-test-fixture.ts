// 只给 board-header-quota-986* 转出，那几份改用新夹具后连同本文件一起删。
import type { HeaderLocale, HeaderWindow } from "./board-header-page-test-fixture.ts";

export { IPHONE_375, coreOf, pairedPage } from "./board-header-page-test-fixture.ts";
export type DetailLabels = Readonly<Record<HeaderLocale, { readonly trigger: RegExp; readonly title: string }>>;
export type QuotaWindow979 = Omit<HeaderWindow, "header" | "meta" | "menu">;
