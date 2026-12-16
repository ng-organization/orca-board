import { expect, it } from "vitest";
import { sanitizeTerminalScreenText } from "./terminal-sanitizer.ts";

it("strips CSI, OSC (BEL and ST), DCS, and 2-byte ESC sequences", () => {
  const raw = [
    "\u001b[1;32mPASS\u001b[0m \u001b[?25hdone",
    "\u001b]0;tab title\u0007\u001b]8;;https://example.test\u001b\\link\u001b]8;;\u001b\\",
    "\u001bP1$r0m\u001b\\after-dcs \u001b(Bplain",
  ].join("\n");
  expect(sanitizeTerminalScreenText(raw)).toBe("PASS done\nlink\nafter-dcs plain");
});

it("strips C0/C1 control characters and BiDi override/isolate controls while keeping tabs and newlines", () => {
  const raw = "a\u0000\u0007\u0008\u001f\u007f\u0085b\tc\u202erev\u202c\u2066iso\u2069\u200f\u061c\nnext";
  expect(sanitizeTerminalScreenText(raw)).toBe("ab\tc\u0072eviso\nnext");
});

it("normalizes CRLF and collapses bare CR progress-bar frames to the final frame per line", () => {
  const raw = "10% [==]\r50% [=====]\r100% [==========]\r\nstep 1\rstep 2\r\n\r\r";
  expect(sanitizeTerminalScreenText(raw)).toBe("100% [==========]\nstep 2\n");
});
