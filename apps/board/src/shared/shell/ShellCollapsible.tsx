// Adapted from shadcn-ui/ui apps/v4/registry/bases/base/ui/collapsible.tsx@e6e247e (MIT, Copyright (c) 2023 shadcn); modified.

import { Collapsible as CollapsiblePrimitive } from "@base-ui/react/collapsible";
import type { LocalizedText } from "@orca-board/i18n";
import type { MouseEvent, ReactElement } from "react";
import { mergeClassNames } from "./class-names.ts";

type CollapsibleChildren = ReactElement | readonly (ReactElement | null)[] | null;

export interface ShellCollapsibleRootProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly disabled?: boolean;
  readonly render?: ReactElement;
  readonly className?: string;
  readonly children: CollapsibleChildren;
}

export function ShellCollapsibleRoot(props: ShellCollapsibleRootProps): ReactElement {
  return (
    <CollapsiblePrimitive.Root
      data-slot="collapsible"
      open={props.open}
      onOpenChange={(nextOpen) => {
        props.onOpenChange(nextOpen);
      }}
      {...(props.disabled !== undefined ? { disabled: props.disabled } : {})}
      {...(props.render !== undefined ? { render: props.render } : {})}
      {...(props.className !== undefined ? { className: props.className } : {})}
    >
      {props.children}
    </CollapsiblePrimitive.Root>
  );
}

export interface ShellCollapsibleTriggerProps {
  readonly ariaLabel?: LocalizedText;
  readonly title?: LocalizedText;
  readonly controlsPanel?: boolean;
  readonly tabIndex?: number;
  readonly disabled?: boolean;
  readonly testId?: string;
  readonly className?: string;
  readonly onPress?: (event: MouseEvent<HTMLButtonElement>) => void;
  readonly children: CollapsibleChildren;
}

export function ShellCollapsibleTrigger(props: ShellCollapsibleTriggerProps): ReactElement {
  return (
    <CollapsiblePrimitive.Trigger
      type="button"
      data-slot="collapsible-trigger"
      {...(props.controlsPanel === false ? { "aria-controls": undefined } : {})}
      {...(props.ariaLabel !== undefined ? { "aria-label": props.ariaLabel } : {})}
      {...(props.title !== undefined ? { title: props.title } : {})}
      {...(props.tabIndex !== undefined ? { tabIndex: props.tabIndex } : {})}
      {...(props.disabled !== undefined ? { disabled: props.disabled } : {})}
      {...(props.testId !== undefined ? { "data-testid": props.testId } : {})}
      {...(props.onPress !== undefined ? { onClick: props.onPress } : {})}
      className={mergeClassNames("appearance-none border-0 bg-transparent", props.className)}
    >
      {props.children}
    </CollapsiblePrimitive.Trigger>
  );
}

export interface ShellCollapsiblePanelProps {
  readonly keepMounted?: boolean;
  readonly className?: string;
  readonly children: CollapsibleChildren;
}

export function ShellCollapsiblePanel(props: ShellCollapsiblePanelProps): ReactElement {
  return (
    <CollapsiblePrimitive.Panel
      data-slot="collapsible-panel"
      {...(props.keepMounted !== undefined ? { keepMounted: props.keepMounted } : {})}
      className={mergeClassNames("min-w-0", props.className)}
    >
      {props.children}
    </CollapsiblePrimitive.Panel>
  );
}
