import type { z } from "zod";

export function parseJson<T>(raw: string, schema: z.ZodType<T>): T {
  const data: unknown = JSON.parse(raw);
  return schema.parse(data);
}
