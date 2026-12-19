import { z } from "zod";

export const HerdrDocGetResultSchema = z.object({
  value: z.unknown(),
  version: z.number().int().nonnegative(),
});
export type HerdrDocGetResult = z.infer<typeof HerdrDocGetResultSchema>;

export const HerdrDocSetResultSchema = z.object({
  version: z.number().int().nonnegative(),
});
export type HerdrDocSetResult = z.infer<typeof HerdrDocSetResultSchema>;

export const HerdrFileReadResultSchema = z.object({
  text: z.string(),
  first: z.number().int().nonnegative(),
  last: z.number().int().nonnegative(),
  lines: z.number().int().nonnegative(),
});
export type HerdrFileReadResult = z.infer<typeof HerdrFileReadResultSchema>;

export const HerdrFileWriteResultSchema = z.object({
  path: z.string().min(1),
  bytes: z.number().int().nonnegative(),
});
export type HerdrFileWriteResult = z.infer<typeof HerdrFileWriteResultSchema>;

export const HerdrRemoveResultSchema = z.object({
  removed: z.string().min(1),
});
export type HerdrRemoveResult = z.infer<typeof HerdrRemoveResultSchema>;

export interface HerdrWaitResult {
  readonly terminal?: string | undefined;
  readonly from?: string | null | undefined;
  readonly ended: boolean;
  readonly reason: string;
  readonly status?: string | null | undefined;
  readonly exit_code?: number | null | undefined;
  readonly signal?: number | null | undefined;
  readonly turn?: number | undefined;
  readonly children?: readonly HerdrWaitResult[] | undefined;
}

export const HerdrWaitResultSchema: z.ZodType<HerdrWaitResult> = z.lazy(() =>
  z.object({
    terminal: z.string().min(1).optional(),
    from: z.string().nullable().optional(),
    ended: z.boolean(),
    reason: z.string(),
    status: z.string().nullable().optional(),
    exit_code: z.number().int().nullable().optional(),
    signal: z.number().int().nullable().optional(),
    turn: z.number().int().nonnegative().optional(),
    children: z.array(HerdrWaitResultSchema).optional(),
  }),
);

export interface HerdrDocGetParams {
  readonly name: string;
  readonly on?: string;
}

export interface HerdrDocSetParams {
  readonly name: string;
  readonly value: unknown;
  readonly version: number;
  readonly on?: string;
}

export interface HerdrFileReadParams {
  readonly path: string;
  readonly on?: string;
  readonly cwd?: string;
}

export interface HerdrFileWriteParams {
  readonly path: string;
  readonly dataBase64: string;
  readonly on?: string;
  readonly cwd?: string;
}

export interface HerdrWaitParams {
  readonly terminal?: string;
  readonly children?: "any" | "all";
  readonly output?: string;
  readonly caller?: string;
  readonly timeout?: number;
}

export interface HerdrKillParams {
  readonly terminal: string;
}

export interface HerdrRemoveParams {
  readonly terminal: string;
}
