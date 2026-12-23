// 把脚本写到终端的字符按 herdr-core 的规则拆成状态。规则照 herdr-core 0.1.23 实测，不照产品代码：
// 产品代码拼错了，这里就拆不出来。只拆脚本会发的 state、app、kind、msg，别的字段跳过。
import type { HerdrStatus } from "../adapters/herdr-types.ts";

const OSC_7501_START = "\u001b]7501;";
const STATES = ["idle", "working", "done", "blocked", "error"] as const;
const KINDS: readonly string[] = ["permission", "question", "auth"];
/** 整段连开头 `ESC ]7501;`（7 字节）和结尾到 4096 字节就作废；结尾按两字节的 `ESC \` 算。 */
const MAX_BODY_BYTES = 4096 - 7 - 2;
const MAX_KEY_LENGTH = 16;
const MAX_APP_LENGTH = 32;
const MAX_MSG_BYTES = 2048;

/** 话是标准 base64 的 UTF-8，补位可省。解不开、超过 2048 字节、含控制字符都返回 null：整条作废。 */
function decodeMsg(encoded: string): string | null {
  if (encoded.endsWith("=") && encoded.length % 4 !== 0) return null;
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.toString("base64").replace(/=+$/u, "") !== encoded.replace(/=+$/u, "")) return null;
  const text = bytes.toString("utf8");
  if (bytes.length > MAX_MSG_BYTES || !Buffer.from(text, "utf8").equals(bytes)) return null;
  return /\p{Cc}/u.test(text) ? null : text;
}

function readBody(body: string): HerdrStatus | null {
  if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) return null;
  const fields = new Map<string, string>();
  for (const pair of body.split(":")) {
    const eq = pair.indexOf("=");
    if (eq < 0) continue;
    const key = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (key.length > MAX_KEY_LENGTH || (key === "app" && value.length > MAX_APP_LENGTH)) return null;
    if (/^[A-Za-z0-9_.,+/=-]*$/u.test(value)) fields.set(key, value);
  }
  const state = STATES.find((known) => known === fields.get("state"));
  const msg = decodeMsg(fields.get("msg") ?? "");
  // 带 id 的是子记录，不是终端自己的状态。
  if (state === undefined || msg === null || fields.has("id")) return null;
  const app = fields.get("app") ?? "";
  const kind = fields.get("kind") ?? "";
  return {
    state,
    ...(/^[A-Za-z0-9_.+-]+$/u.test(app) ? { app } : {}),
    ...(state === "blocked" && KINDS.includes(kind) ? { kind } : {}),
    ...(msg !== "" ? { msg } : {}),
  };
}

/** 每段 OSC 7501 一项，按发出的先后；herdr-core 会整条作废的那段是 null。 */
export function readHerdrStatuses(output: string): readonly (HerdrStatus | null)[] {
  return output.split(OSC_7501_START).slice(1).map((rest) => {
    const ends = ["\u0007", "\u001b\\"].map((end) => rest.indexOf(end)).filter((at) => at >= 0);
    if (ends.length === 0) return null;
    // 夹在中间没编码的换行这类字符（U+0000 到 U+001F），终端先丢掉再拆。
    return readBody(Array.from(rest.slice(0, Math.min(...ends))).filter((char) => char >= " ").join(""));
  });
}
