import { z } from "zod";
import { TerminalIdSchema } from "../shared/identifiers.ts";

export const TERMINAL_SCREEN_STREAM_EVENT_KINDS = [
  "init",
  "output",
  "resize",
  "end",
] as const;

export const TerminalScreenStreamEventKindSchema = z.enum(
  TERMINAL_SCREEN_STREAM_EVENT_KINDS,
);
export type TerminalScreenStreamEventKind = z.infer<
  typeof TerminalScreenStreamEventKindSchema
>;

export const TerminalDimensionSchema = z.number().int().min(1).max(65535);

export const WatchTerminalScreenInputSchema = z
  .strictObject({
    terminalId: TerminalIdSchema,
    cols: TerminalDimensionSchema.optional(),
    rows: TerminalDimensionSchema.optional(),
  })
  .superRefine((input, ctx) => {
    if ((input.cols === undefined) !== (input.rows === undefined)) {
      ctx.addIssue({
        code: "custom",
        path: [input.cols === undefined ? "cols" : "rows"],
        message: "cols and rows must be provided together",
      });
    }
  });
export type WatchTerminalScreenInput = z.infer<
  typeof WatchTerminalScreenInputSchema
>;

export const ResizeTerminalScreenInputSchema = z.strictObject({
  terminalId: TerminalIdSchema,
  streamId: z.string().min(1),
  cols: TerminalDimensionSchema,
  rows: TerminalDimensionSchema,
});
export type ResizeTerminalScreenInput = z.infer<
  typeof ResizeTerminalScreenInputSchema
>;

export const ResizeTerminalScreenOutputSchema = z.strictObject({
  cols: TerminalDimensionSchema,
  rows: TerminalDimensionSchema,
});
export type ResizeTerminalScreenOutput = z.infer<
  typeof ResizeTerminalScreenOutputSchema
>;

export const MAX_TERMINAL_SCREEN_INPUT_BYTES = 65536;

export const SendTerminalScreenInputSchema = z
  .strictObject({
    terminalId: TerminalIdSchema,
    streamId: z.string().min(1),
    data: z.string().min(1).max(MAX_TERMINAL_SCREEN_INPUT_BYTES),
  })
  .superRefine((input, ctx) => {
    if (
      new TextEncoder().encode(input.data).byteLength >
      MAX_TERMINAL_SCREEN_INPUT_BYTES
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["data"],
        message: `data must not exceed ${String(MAX_TERMINAL_SCREEN_INPUT_BYTES)} UTF-8 bytes`,
      });
    }
  });
export type SendTerminalScreenInput = z.infer<
  typeof SendTerminalScreenInputSchema
>;

export const SendTerminalScreenOutputSchema = z.strictObject({
  bytes: z.number().int().nonnegative(),
});
export type SendTerminalScreenOutput = z.infer<
  typeof SendTerminalScreenOutputSchema
>;

export const TerminalScreenInitEventSchema = z.strictObject({
  kind: z.literal("init"),
  cols: TerminalDimensionSchema,
  rows: TerminalDimensionSchema,
  streamId: z.string().min(1).optional(),
});
export type TerminalScreenInitEvent = z.infer<
  typeof TerminalScreenInitEventSchema
>;

export const TerminalScreenOutputEventSchema = z.strictObject({
  kind: z.literal("output"),
  data: z.string(),
});
export type TerminalScreenOutputEvent = z.infer<
  typeof TerminalScreenOutputEventSchema
>;

export const TerminalScreenResizeEventSchema = z.strictObject({
  kind: z.literal("resize"),
  cols: TerminalDimensionSchema,
  rows: TerminalDimensionSchema,
});
export type TerminalScreenResizeEvent = z.infer<
  typeof TerminalScreenResizeEventSchema
>;

export const TerminalScreenEndEventSchema = z.strictObject({
  kind: z.literal("end"),
  reason: z.string().min(1),
});
export type TerminalScreenEndEvent = z.infer<
  typeof TerminalScreenEndEventSchema
>;

export const TerminalScreenStreamEventSchema = z.discriminatedUnion("kind", [
  TerminalScreenInitEventSchema,
  TerminalScreenOutputEventSchema,
  TerminalScreenResizeEventSchema,
  TerminalScreenEndEventSchema,
]);
export type TerminalScreenStreamEvent = z.infer<
  typeof TerminalScreenStreamEventSchema
>;
