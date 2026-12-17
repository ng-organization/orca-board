import type { OneTimeCode } from "@orca-board/contract";
import type { LocalizedText } from "@orca-board/i18n";
import { useMemo, type ReactElement } from "react";
import { encode } from "uqr";

const QR_QUIET_BORDER_MODULES = 3;

export interface QrSvgModel {
  readonly border: number;
  readonly totalSize: number;
  readonly matrix: readonly (readonly boolean[])[];
  readonly pathData: string;
}

export function buildPairingQrUrl(origin: string, code: OneTimeCode): string {
  const normalizedOrigin = origin.endsWith("/") ? origin.slice(0, -1) : origin;
  return `${normalizedOrigin}/#code=${encodeURIComponent(code)}`;
}

function buildSvgModulePath(matrix: readonly (readonly boolean[])[]): string {
  const commands: string[] = [];
  for (let y = 0; y < matrix.length; y += 1) {
    const row = matrix[y];
    if (row === undefined) continue;
    for (let x = 0; x < row.length; x += 1) {
      if (row[x] === true) {
        commands.push(`M${String(x)} ${String(y)}h1v1h-1z`);
      }
    }
  }
  return commands.join("");
}

export function buildQrSvgModel(content: string): QrSvgModel {
  const encoded = encode(content, {
    ecc: "M",
    border: QR_QUIET_BORDER_MODULES,
  });
  return {
    border: QR_QUIET_BORDER_MODULES,
    totalSize: encoded.size,
    matrix: encoded.data,
    pathData: buildSvgModulePath(encoded.data),
  };
}

export interface QrCodeSvgProps {
  readonly content: string;
  readonly ariaLabel: LocalizedText;
}

export function QrCodeSvg(props: QrCodeSvgProps): ReactElement {
  const model = useMemo(() => buildQrSvgModel(props.content), [props.content]);
  const viewBox = `0 0 ${String(model.totalSize)} ${String(model.totalSize)}`;

  return (
    <svg
      className="block aspect-square size-(--size-qr-code) max-w-full shrink-0 rounded-sm bg-qr-bg"
      viewBox={viewBox}
      shapeRendering="crispEdges"
      role="img"
      aria-label={props.ariaLabel}
      data-testid="pairing-qr-svg"
    >
      <rect className="fill-qr-bg" width={model.totalSize} height={model.totalSize} />
      <path className="fill-qr-fg" d={model.pathData} />
    </svg>
  );
}
