// 「不同家」只看模型属于哪家厂商，不看跑在哪个 AI 程序上；只装了一家时才降级放行，并且要标出来。
import { AiProgramEntrySchema } from "@orca-board/contract";
import { expect, it } from "vitest";
import { evaluateVendorDifference } from "./work-group-vendor-check.ts";

type Input = Parameters<typeof evaluateVendorDifference>[0];

const AGY = AiProgramEntrySchema.parse({ id: "agy", mode: "cli", adapter: "builtin:agy", modelVendorRules: { gemini: "google", claude: "anthropic" } });
const CLAUDE = AiProgramEntrySchema.parse({ id: "claude_code", mode: "cli", adapter: "builtin:claude_code", modelVendorRules: { claude: "anthropic" } });
const TWO_VENDORS = { programs: [AGY, CLAUDE], availableVendors: ["anthropic", "google"] };
const ONE_VENDOR = { programs: [CLAUDE], availableVendors: ["anthropic"] };

const reviewer = (aiProgram: string, model: string, mustDifferVendorFrom = ["worker"]): Input["role"] => ({ id: "reviewer", aiProgram, model, mustDifferVendorFrom });
const peer = (roleId: string, aiProgram: string, model: string): Input["peers"][number] => ({ roleId, aiProgram, model });
const saying = (pattern: RegExp): unknown => expect.stringMatching(pattern);
const SONNET_WORKER = peer("worker", "claude_code", "claude-sonnet-4-6");

const PASSES: readonly { readonly name: string; readonly input: Input }[] = [
  { name: "同一个 AI 程序跑两家的模型", input: { ...TWO_VENDORS, role: reviewer("agy", "gemini-3-pro"), peers: [peer("worker", "agy", "claude-sonnet-4-6")] } },
  {
    name: "没列进去的角色撞同家不管",
    input: {
      ...TWO_VENDORS, role: reviewer("claude_code", "claude-opus-4-6"),
      peers: [peer("worker", "agy", "gemini-3-pro"), peer("dispatcher", "claude_code", "claude-sonnet-4-6")],
    },
  },
  { name: "没要求跟谁不同家", input: { programs: [AGY], availableVendors: ["google"], role: reviewer("agy", "gemini-3-pro", []), peers: [peer("worker", "agy", "gemini-3-pro")] } },
  { name: "要求了但组里没有那个角色", input: { programs: [AGY], availableVendors: ["google"], role: reviewer("agy", "gemini-3-pro"), peers: [peer("dispatcher", "agy", "gemini-3-pro")] } },
];

it.each(PASSES)("放行，不算降级：$name", ({ input }) => {
  expect(evaluateVendorDifference(input)).toEqual({ ok: true, degradedToSameVendor: false });
});

it.each([["anthropic"], [" Anthropic "]])("只装了一家（%j）、模型不同：放行，标成降级，说明里写是哪家", (vendor) => {
  const result = evaluateVendorDifference({ ...ONE_VENDOR, availableVendors: [vendor], role: reviewer("claude_code", "claude-opus-4-6"), peers: [SONNET_WORKER] });
  expect(result).toMatchObject({ ok: true, degradedToSameVendor: true, warning: saying(/anthropic/u) });
});

const REFUSALS: readonly { readonly name: string; readonly reason: string; readonly input: Input }[] = [
  { name: "装了两家，两个程序跑同一家的模型", reason: "same_vendor_conflict", input: { ...TWO_VENDORS, role: reviewer("agy", "claude-opus-4-6"), peers: [SONNET_WORKER] } },
  { name: "查不出装了哪几家，不当成只有一家", reason: "same_vendor_conflict", input: { ...ONE_VENDOR, availableVendors: [], role: reviewer("claude_code", "claude-opus-4-6"), peers: [SONNET_WORKER] } },
  { name: "只装了一家，但模型一样", reason: "same_model_conflict", input: { ...ONE_VENDOR, role: reviewer("claude_code", "claude-sonnet-4-6"), peers: [SONNET_WORKER] } },
  { name: "模型只差大小写和空格", reason: "same_model_conflict", input: { ...ONE_VENDOR, role: reviewer("claude_code", " Claude-Sonnet-4-6 "), peers: [SONNET_WORKER] } },
  {
    name: "头一个同行不撞，第二个撞模型", reason: "same_model_conflict",
    input: {
      ...ONE_VENDOR, role: reviewer("claude_code", "claude-opus-4-6", ["worker", "verifier"]),
      peers: [SONNET_WORKER, peer("verifier", "claude_code", "claude-opus-4-6")],
    },
  },
  { name: "认不出自己的模型是哪家", reason: "unknown_model_vendor", input: { ...TWO_VENDORS, role: reviewer("agy", "mystery-1"), peers: [SONNET_WORKER] } },
  { name: "认不出同行的模型是哪家", reason: "unknown_model_vendor", input: { ...TWO_VENDORS, role: reviewer("agy", "gemini-3-pro"), peers: [peer("worker", "claude_code", "unknown-x")] } },
  { name: "自己的 AI 程序不在表里", reason: "unknown_ai_program", input: { ...TWO_VENDORS, role: reviewer("missing", "gemini-3-pro"), peers: [SONNET_WORKER] } },
  { name: "同行的 AI 程序不在表里", reason: "unknown_ai_program", input: { ...TWO_VENDORS, role: reviewer("agy", "gemini-3-pro"), peers: [peer("worker", "missing", "claude-sonnet-4-6")] } },
];

it.each(REFUSALS)("拒绝并说明原因：$name", ({ reason, input }) => {
  expect(evaluateVendorDifference(input)).toEqual({ ok: false, reason, message: saying(/\S/u) });
});
