// Adapted from shadcn-ui/ui apps/v4/registry/bases/base/ui/drawer.tsx@e6e247e (MIT, Copyright (c) 2023 shadcn); modified.

import { Drawer as DrawerPrimitive, type DrawerPopupProps } from "@base-ui/react/drawer";
import type { LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";

export type SafeJsxChildren = ReactElement | readonly (ReactElement | null)[] | null;

export interface ShellDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly ariaLabel: LocalizedText;
  readonly finalFocus?: NonNullable<DrawerPopupProps["finalFocus"]>;
  readonly testId?: string;
  readonly className?: string;
  readonly children: SafeJsxChildren;
}

export function ShellDrawer(props: ShellDrawerProps): ReactElement {
  return (
    <DrawerPrimitive.Root
      open={props.open}
      onOpenChange={props.onOpenChange}
      modal
      swipeDirection="left"
    >
      <DrawerPrimitive.Portal>
        <DrawerPrimitive.Backdrop
          data-slot="drawer-backdrop"
          className="fixed inset-0 z-40 bg-shadow select-none"
        />
        <DrawerPrimitive.Viewport
          data-slot="drawer-viewport"
          className="fixed inset-0 z-50 flex select-none"
        >
          <DrawerPrimitive.Popup
            data-slot="drawer-popup"
            aria-label={props.ariaLabel}
            {...(props.finalFocus !== undefined ? { finalFocus: props.finalFocus } : {})}
            {...(props.testId !== undefined ? { "data-testid": props.testId } : {})}
            className={mergeClassNames(
              "flex h-full max-h-full min-h-0 w-(--size-drawer-width) max-w-(--size-drawer-max-width) flex-col border-r border-border-subtle bg-bg-surface pt-(--space-safe-top) pb-(--space-safe-bottom) text-text-primary shadow-card outline-none select-none",
              props.className,
            )}
          >
            <DrawerPrimitive.Content
              data-slot="drawer-content"
              className="flex min-h-0 flex-1 flex-col overflow-hidden overscroll-contain"
            >
              {props.children}
            </DrawerPrimitive.Content>
          </DrawerPrimitive.Popup>
        </DrawerPrimitive.Viewport>
      </DrawerPrimitive.Portal>
    </DrawerPrimitive.Root>
  );
}
