// #1449 的名单整份进沙箱设置，按文件名认的也算。写法能不能挡住，是拿真 Claude 核的（2.1.357）。
import { describe, expect, it } from "vitest";
import { SECRET_LOCATIONS } from "@orca-board/host-runtime";
import { planCommandSandbox } from "./plan.ts";

async function places() {
  const plan = await planCommandSandbox({
    adapter: "builtin:claude_code", cwd: "/srv/trees/review", account: null,
    exec: (argv) => {
      const [program = "", first = ""] = argv;
      const said = (stdout: string, code = 0) => Promise.resolve({ code, stdout });
      if (program === "printenv") return first === "HOME" ? said("/home/probe\n") : said("", 1);
      if (program === "uname") return said("Darwin\n");
      if (program === "claude") return said("2.1.357\n");
      if (program === "git" && argv.includes("remote")) return said("");
      if (program === "git") return said(argv.includes("--show-toplevel") ? "/srv/trees/review\n/srv/repo/.git\n" : "/srv/repo/.git\n");
      return said("", 1);
    },
  });
  if (!plan.ok) throw new Error(plan.reason);
  return plan.places;
}

describe("密钥名单整份交给沙箱设置", () => {
  it("固定路径和没例外的文件名进 credentialFiles，有例外的另给，一条不少", async () => {
    const { credentialFiles, exceptedSecrets } = await places();
    const missing = SECRET_LOCATIONS.filter((location) => {
      if (location.kind !== "file_name") return !credentialFiles.includes(`~/${location.path}`);
      const glob = `/**/${location.name}${location.match === "prefix" ? "*" : ""}`;
      return !(location.except.length === 0 ? credentialFiles : exceptedSecrets.denyRead).includes(glob);
    });
    expect(missing).toEqual([]);
    expect(credentialFiles).toEqual(expect.arrayContaining(["/**/.env", "/**/.claude.json", "/**/.claude.json.*", "/**/.credentials.json", "/**/role-credential.json"]));
    expect(exceptedSecrets).toEqual({ denyRead: ["/**/.env*"], allowRead: ["/**/.env.example", "/**/.env.sample", "/**/.env.template"] });
  });

  it("credentialFiles 里按文件名认的，一条都不盖住三个样例（#1859）", async () => {
    const { credentialFiles } = await places();
    const byName = credentialFiles.filter((entry) => entry.startsWith("/**/"));
    const covering = [".env.example", ".env.sample", ".env.template"].flatMap((sample) =>
      byName.filter((entry) => new RegExp(`^${entry.slice("/**/".length).replaceAll(".", "\\.").replaceAll("*", ".*")}$`, "iu").test(sample)),
    );
    expect(byName).not.toEqual([]);
    expect(covering).toEqual([]);
  });

  it.each([
    ["Mac 的 agy-swap 账号令牌目录", "~/Library/Application Support/agy-swap/credentials"],
    ["Linux 的 agy-swap 账号令牌目录", "~/.local/share/agy-swap/credentials"],
  ])("%s 明写进 credentialFiles（#1859）", async (label, entry) => {
    const { credentialFiles } = await places();
    expect(credentialFiles, `${label}不在 credentialFiles 里`).toContain(entry);
  });
});

function sandboxCoversPath(credentialFiles: readonly string[], fullPath: string): boolean {
  const base = fullPath.slice(fullPath.lastIndexOf("/") + 1);
  return credentialFiles
    .filter((entry) => entry.startsWith("/**/"))
    .some((entry) => new RegExp(`^${entry.slice("/**/".length).replaceAll(".", "\\.").replaceAll("*", ".*")}$`, "iu").test(base));
}

describe("沙箱禁读名单包含 .antigravity-oauth-token. 前缀（#1912）", () => {
  it("/**/.antigravity-oauth-token.* 明写进 credentialFiles", async () => {
    const { credentialFiles } = await places();
    expect(credentialFiles).toContain("/**/.antigravity-oauth-token.*");
  });

  it("/**/antigravity-oauth-token 照旧在 credentialFiles，exceptedSecrets 不变", async () => {
    const { credentialFiles, exceptedSecrets } = await places();
    expect(credentialFiles).toContain("/**/antigravity-oauth-token");
    expect(exceptedSecrets).toEqual({
      denyRead: ["/**/.env*"],
      allowRead: ["/**/.env.example", "/**/.env.sample", "/**/.env.template"],
    });
  });

  it.each([
    "/home/probe/.gemini/antigravity-cli/.antigravity-oauth-token.1a2b3c",
    "/home/probe/.local/share/agy-swap/sessions/1/antigravity-cli/.antigravity-oauth-token.99999.tmp",
    "/elsewhere/antigravity-cli/.antigravity-oauth-token.1a2b3c",
    "/srv/trees/review/.antigravity-oauth-token.99999.tmp",
    "/srv/work/.ANTIGRAVITY-OAUTH-TOKEN.1A2B3C",
  ])("credentialFiles 盖住：%s", async (fullPath) => {
    const { credentialFiles } = await places();
    expect(sandboxCoversPath(credentialFiles, fullPath)).toBe(true);
  });

  it.each([
    "/elsewhere/antigravity-cli/settings.json",
    "/srv/trees/review/antigravity-oauth-token-notes.md",
    "/srv/trees/review/docs/antigravity-oauth-token.md",
    "/srv/trees/review/.antigravity-oauth-token",
    "/srv/trees/review/antigravity-oauth-token.md",
    "/srv/trees/review/.antigravity-oauth-token-notes",
  ])("credentialFiles 不盖住：%s", async (fullPath) => {
    const { credentialFiles } = await places();
    expect(sandboxCoversPath(credentialFiles, fullPath)).toBe(false);
  });
});

const PROBE_HOME = "/home/probe";

function sandboxCoversEntry(credentialFiles: readonly string[], fullPath: string): boolean {
  if (sandboxCoversPath(credentialFiles, fullPath)) return true;
  const lower = fullPath.toLowerCase();
  const homePrefix = `${PROBE_HOME}/`;
  const rel = lower.startsWith(homePrefix) ? lower.slice(homePrefix.length) : null;
  if (rel === null) return false;
  return credentialFiles
    .filter((entry) => entry.startsWith("~/"))
    .some((entry) => {
      const target = entry.slice("~/".length).toLowerCase();
      return rel === target || rel.startsWith(`${target}/`);
    });
}

describe("沙箱禁读名单补充四类令牌与登录文件（#1912）", () => {
  it.each([
    "/**/antigravity-oauth-token.tmp-*",
    "/**/.credentials.json.*",
    "/**/antigravity-oauth-token-unified",
    "/**/antigravity-oauth-token-unified.tmp-*",
    "~/.gemini/jetski-standalone-oauth-token",
  ])("%s 明写进 credentialFiles", async (expectedEntry) => {
    const { credentialFiles } = await places();
    expect(credentialFiles).toContain(expectedEntry);
  });

  it("jetski-standalone-oauth-token 不写成任意目录通配，exceptedSecrets 不变", async () => {
    const { credentialFiles, exceptedSecrets } = await places();
    expect(credentialFiles).not.toContain("/**/jetski-standalone-oauth-token");
    expect(exceptedSecrets).toEqual({
      denyRead: ["/**/.env*"],
      allowRead: ["/**/.env.example", "/**/.env.sample", "/**/.env.template"],
    });
  });

  it.each([
    `${PROBE_HOME}/.gemini/antigravity-cli/antigravity-oauth-token.tmp-1a2b3c`,
    "/srv/trees/review/antigravity-oauth-token.tmp-9f8e7d",
    "/elsewhere/antigravity-cli/antigravity-oauth-token.tmp-1a2b3c",
    "/srv/work/ANTIGRAVITY-OAUTH-TOKEN.TMP-1A2B3C",
    `${PROBE_HOME}/.claude/.credentials.json.1a2b3c`,
    "/srv/trees/review/.credentials.json.bak",
    "/elsewhere/claude-dir/.credentials.json.tmp-1a2b3c",
    "/srv/work/.CREDENTIALS.JSON.1A2B3C",
    `${PROBE_HOME}/.gemini/antigravity-cli/antigravity-oauth-token-unified`,
    "/srv/trees/review/antigravity-oauth-token-unified",
    "/elsewhere/antigravity-cli/antigravity-oauth-token-unified",
    "/srv/work/ANTIGRAVITY-OAUTH-TOKEN-UNIFIED",
    `${PROBE_HOME}/.gemini/antigravity-cli/antigravity-oauth-token-unified.tmp-1a2b3c`,
    "/srv/trees/review/antigravity-oauth-token-unified.tmp-9f8e7d",
    "/elsewhere/antigravity-cli/antigravity-oauth-token-unified.tmp-1a2b3c",
    "/srv/work/ANTIGRAVITY-OAUTH-TOKEN-UNIFIED.TMP-1A2B3C",
    `${PROBE_HOME}/.gemini/jetski-standalone-oauth-token`,
    `${PROBE_HOME}/.GEMINI/JETSKI-STANDALONE-OAUTH-TOKEN`,
  ])("credentialFiles 盖住：%s", async (fullPath) => {
    const { credentialFiles } = await places();
    expect(sandboxCoversEntry(credentialFiles, fullPath)).toBe(true);
  });

  it.each([
    "/elsewhere/.gemini/jetski-standalone-oauth-token",
    "/srv/trees/review/.gemini/jetski-standalone-oauth-token",
    "/srv/trees/review/jetski-standalone-oauth-token",
    `${PROBE_HOME}/jetski-standalone-oauth-token`,
    `${PROBE_HOME}/.gemini/settings.json`,
    `${PROBE_HOME}/.gemini/jetski-standalone-oauth-token.md`,
    "/elsewhere/antigravity-cli/antigravity-oauth-token.md",
    "/srv/trees/review/antigravity-oauth-token-unified.md",
    `${PROBE_HOME}/.claude/settings.json`,
    "/elsewhere/claude-dir/settings.json",
    "/srv/trees/review/credentials.json.1a2b3c",
  ])("credentialFiles 不盖住：%s", async (fullPath) => {
    const { credentialFiles } = await places();
    expect(sandboxCoversEntry(credentialFiles, fullPath)).toBe(false);
  });
});

