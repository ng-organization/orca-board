import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { bottomNavButtonClass, bottomNavIconClass } from "../bottom-nav/bottom-nav-button-class.ts";
import { isMoreMenuEntry, type BottomNavEntry, type BottomNavLayout, type MoreMenuHandlers } from "../bottom-nav/bottom-nav-entry.ts";
import { BottomNavIcon, type BottomNavIconName } from "../bottom-nav/BottomNavIcon.tsx";

export interface SidebarMoreMenuProps extends MoreMenuHandlers {
  readonly locale: Locale;
  readonly layout: BottomNavLayout;
  readonly activeEntry: BottomNavEntry | null;
  readonly onToggleLocale: () => void;
}

interface MoreMenuStyle {
  readonly positioner: string;
  readonly popup: string;
  readonly item: string;
  readonly separator: string;
}

// 手机上那一层贴着屏幕底边、跟屏幕一样宽，不跟着按钮走，所以盖掉弹层库按按钮算出来的位置。
const MENU_STYLES: Readonly<Record<BottomNavLayout, MoreMenuStyle>> = {
  phone: {
    positioner: "fixed! inset-x-0! top-auto! bottom-0! z-50 w-full! transform-none! outline-none",
    popup:
      "max-h-dvh w-full overflow-y-auto overscroll-contain rounded-t-xl border-t border-border-subtle bg-bg-surface pt-4 pb-(--size-ctx-sheet-safe-bottom) text-text-primary shadow-card outline-none transition-transform duration-200 ease-out motion-reduce:transition-none data-ending-style:translate-y-full data-starting-style:translate-y-full",
    item: "min-h-13 gap-3 px-5 text-body",
    separator: "mx-5 my-1.5",
  },
  desktop: {
    positioner: "z-50 outline-none",
    popup:
      "max-h-(--available-height) min-w-60 overflow-y-auto overscroll-contain rounded-xl border border-border-strong bg-bg-raised p-1.5 text-text-primary shadow-card outline-none",
    item: "min-h-11 gap-3 rounded-md px-3 text-agent",
    separator: "mx-3 my-1",
  },
};

function MoreMenuRow(props: {
  readonly testId: string;
  readonly icon: BottomNavIconName;
  readonly label: LocalizedText;
  readonly hint?: LocalizedText;
  readonly active: boolean;
  readonly className: string;
  /** 按住「更多」拖到这一项上松手，也算选中。 */
  readonly selectOnDragRelease: boolean;
  readonly onSelect: () => void;
}): ReactElement {
  return (
    <MenuPrimitive.Item
      data-testid={props.testId}
      onClick={props.onSelect}
      onMouseUp={(event) => { if (!props.selectOnDragRelease) event.preventBaseUIHandler(); }}
      className={mergeClassNames(
        "flex w-full cursor-pointer items-center leading-tight outline-none select-none data-highlighted:bg-bg-hover",
        props.active ? "text-accent" : "text-text-primary",
        props.className,
      )}
    >
      <BottomNavIcon name={props.icon} className={props.active ? "size-5" : "size-5 text-text-secondary"} />
      <span className="min-w-0 flex-1">{props.label}</span>
      {props.hint !== undefined ? <span className="shrink-0 text-caption text-text-muted">{props.hint}</span> : null}
    </MenuPrimitive.Item>
  );
}

function MoreMenuRows(props: SidebarMoreMenuProps & { readonly styles: MoreMenuStyle }): ReactElement {
  const { locale, activeEntry, styles, onOpenRoles } = props;
  // 手机那层贴底升起，正好把最后一项送到指针底下：原地按久一点再松手不能算选中。
  const shared = { className: styles.item, selectOnDragRelease: props.layout === "desktop" };
  return (
    <>
      <MoreMenuRow {...shared} testId="ci-open-button" icon="ci" label={t(locale, "board.ci_entry")} active={activeEntry === "ci"} onSelect={props.onOpenCi} />
      <MoreMenuRow {...shared} testId="quota-open-button" icon="quota" label={t(locale, "board.quota_entry")} active={activeEntry === "quota"} onSelect={props.onOpenQuota} />
      <MoreMenuRow {...shared} testId="devices-open-button" icon="devices" label={t(locale, "board.devices_entry")} active={activeEntry === "devices"} onSelect={props.onOpenDevices} />
      {onOpenRoles !== undefined ? (
        <MoreMenuRow {...shared} testId="roles-open-button" icon="roles" label={t(locale, "board.roles_entry")} active={activeEntry === "roles"} onSelect={onOpenRoles} />
      ) : null}
      <MenuPrimitive.Separator className={mergeClassNames("h-px bg-border-subtle", styles.separator)} />
      <MoreMenuRow
        {...shared} testId="locale-toggle" icon="language" label={t(locale, "board.locale_toggle_aria")} hint={t(locale, "board.locale_toggle_short")}
        active={false} onSelect={props.onToggleLocale}
      />
    </>
  );
}

export function SidebarMoreMenu(props: SidebarMoreMenuProps): ReactElement {
  const { locale, layout } = props;
  const isPhone = layout === "phone";
  const styles = MENU_STYLES[layout];
  const active = isMoreMenuEntry(props.activeEntry);
  const label = t(locale, "board.more_entry");
  return (
    <MenuPrimitive.Root>
      <MenuPrimitive.Trigger data-testid="more-open-button" aria-pressed={active} className={bottomNavButtonClass(layout, active)}>
        <BottomNavIcon name="more" className={bottomNavIconClass(layout)} />
        <span>{label}</span>
      </MenuPrimitive.Trigger>
      <MenuPrimitive.Portal>
        {isPhone ? (
          <MenuPrimitive.Backdrop
            data-testid="more-menu-backdrop"
            className="fixed inset-0 z-50 bg-shadow transition-opacity duration-200 select-none motion-reduce:transition-none data-ending-style:opacity-0 data-starting-style:opacity-0"
          />
        ) : null}
        <MenuPrimitive.Positioner side="top" align="end" sideOffset={6} className={styles.positioner}>
          <MenuPrimitive.Popup data-testid="more-menu-popup" aria-label={label} className={styles.popup}>
            {isPhone ? <p aria-hidden="true" className="m-0 px-5 pb-2 text-project leading-tight font-semibold">{label}</p> : null}
            <MoreMenuRows {...props} styles={styles} />
          </MenuPrimitive.Popup>
        </MenuPrimitive.Positioner>
      </MenuPrimitive.Portal>
    </MenuPrimitive.Root>
  );
}
