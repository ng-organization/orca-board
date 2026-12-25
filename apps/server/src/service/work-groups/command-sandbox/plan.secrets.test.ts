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
