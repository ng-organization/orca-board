// Adapted from https://github.com/shadcn-ui/ui/blob/e6e247e/apps/v4/registry/bases/base/ui/alert-dialog.tsx (MIT, Copyright (c) 2023 shadcn); modified.

import { AlertDialog as AlertDialogPrimitive } from "@base-ui/react/alert-dialog";
import type { LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";

export interface DeviceRevokeDialogProps {
  readonly open: boolean;
  readonly title: LocalizedText;
  readonly description: LocalizedText;
  readonly cancelLabel: LocalizedText;
  readonly confirmLabel: LocalizedText;
  readonly isSubmitting: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
  readonly finalFocus?: () => HTMLElement | null;
}

export function DeviceRevokeDialog(props: DeviceRevokeDialogProps): ReactElement {
  return (
    <AlertDialogPrimitive.Root
      open={props.open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) props.onCancel();
      }}
    >
      <AlertDialogPrimitive.Portal>
        <AlertDialogPrimitive.Backdrop
          data-slot="alert-dialog-backdrop"
          className="fixed inset-0 z-40 bg-shadow"
        />
        <AlertDialogPrimitive.Viewport
          data-slot="alert-dialog-viewport"
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
        >
          <AlertDialogPrimitive.Popup
            data-slot="alert-dialog-popup"
            data-testid="device-revoke-dialog"
            {...(props.finalFocus !== undefined ? { finalFocus: props.finalFocus } : {})}
            className="w-full max-w-md min-w-0 rounded-xl border border-border-subtle bg-bg-raised p-4 text-text-primary shadow-card outline-none"
          >
            <AlertDialogPrimitive.Title className="m-0 text-project leading-tight font-semibold wrap-anywhere text-text-primary">
              {props.title}
            </AlertDialogPrimitive.Title>
            <AlertDialogPrimitive.Description className="m-0 mt-2 text-agent leading-body wrap-anywhere text-text-secondary">
              {props.description}
            </AlertDialogPrimitive.Description>
            <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
              <AlertDialogPrimitive.Close
                disabled={props.isSubmitting}
                className="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-lg border border-border-subtle bg-bg-subtle px-3 py-1.5 text-caption leading-body font-medium whitespace-nowrap text-text-primary hover:border-border-strong hover:bg-bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-0 lg:min-w-0"
              >
                {props.cancelLabel}
              </AlertDialogPrimitive.Close>
              <button
                type="button"
                disabled={props.isSubmitting}
                onClick={props.onConfirm}
                className="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-lg border-0 bg-danger-solid px-3 py-1.5 text-caption leading-body font-semibold whitespace-nowrap text-text-on-accent hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-0 lg:min-w-0"
              >
                {props.confirmLabel}
              </button>
            </div>
          </AlertDialogPrimitive.Popup>
        </AlertDialogPrimitive.Viewport>
      </AlertDialogPrimitive.Portal>
    </AlertDialogPrimitive.Root>
  );
}
