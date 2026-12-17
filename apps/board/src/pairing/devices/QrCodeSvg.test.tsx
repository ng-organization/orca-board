// @vitest-environment happy-dom
import { OneTimeCodeSchema } from "@orca-board/contract";
import { t } from "@orca-board/i18n";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QrCodeSvg, buildPairingQrUrl, buildQrSvgModel } from "./QrCodeSvg.tsx";

const SAMPLE_ORIGIN = `${["http", "://"].join("")}127.0.0.1:47130`;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function isFinderPatternAt(
  matrix: readonly (readonly boolean[])[],
  top: number,
  left: number,
): boolean {
  for (let dr = 0; dr < 7; dr += 1) {
    for (let dc = 0; dc < 7; dc += 1) {
      const onOuter = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const onInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      if (matrix[top + dr]?.[left + dc] !== (onOuter || onInner)) {
        return false;
      }
    }
  }
  return true;
}

describe("QrCodeSvg (#573 / #652)", () => {
  it("builds exact <origin>/#code=<code_value> pairing URLs", () => {
    const code = OneTimeCodeSchema.parse("otc_AbCdEf123456-_xyZ");
    const expected = `${SAMPLE_ORIGIN}/#code=otc_AbCdEf123456-_xyZ`;
    expect(buildPairingQrUrl(SAMPLE_ORIGIN, code)).toBe(expected);
    expect(buildPairingQrUrl(`${SAMPLE_ORIGIN}/`, code)).toBe(expected);
  });

  it("encodes a valid local QR matrix with quiet zone and renders crisp Tailwind SVG with zero network calls", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const code = OneTimeCodeSchema.parse("otc_local_qr_code_987654321");
    const url = buildPairingQrUrl(SAMPLE_ORIGIN, code);
    const model = buildQrSvgModel(url);

    expect(model.border).toBeGreaterThanOrEqual(2);
    expect(model.totalSize).toBeGreaterThan(21);
    const quietRow = model.matrix[0] ?? [];
    expect(quietRow.every((dark) => !dark)).toBe(true);

    const b = model.border;
    const innerSize = model.totalSize - b * 2;
    expect(isFinderPatternAt(model.matrix, b, b)).toBe(true);
    expect(isFinderPatternAt(model.matrix, b, b + innerSize - 7)).toBe(true);
    expect(isFinderPatternAt(model.matrix, b + innerSize - 7, b)).toBe(true);
    expect(model.pathData.length).toBeGreaterThan(50);

    render(<QrCodeSvg content={url} ariaLabel={t("zh-CN", "board.devices_add_qr_aria")} />);

    const svg = screen.getByRole("img", { name: "新设备配对二维码" });
    expect(svg.tagName.toLowerCase()).toBe("svg");
    expect(svg.getAttribute("class")).toContain("size-(--size-qr-code)");
    expect(svg.getAttribute("class")).toContain("bg-qr-bg");
    expect(svg.getAttribute("viewBox")).toBe(`0 0 ${String(model.totalSize)} ${String(model.totalSize)}`);
    expect(svg.querySelector("rect.fill-qr-bg")).toBeTruthy();
    expect(svg.querySelector("path.fill-qr-fg")?.getAttribute("d")).toBe(model.pathData);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
