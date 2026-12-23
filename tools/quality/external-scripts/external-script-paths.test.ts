import { describe, expect, it } from "vitest";
import { findExternalScriptPaths } from "./external-script-paths.ts";

function paths(line: string): readonly string[] {
  return findExternalScriptPaths(line).map((hit) => hit.path);
}

describe("findExternalScriptPaths", () => {
  it.each([
    ["路径里有占位、变量、通配", "跑 ~/.cache/<项目>/${NAME}/*.sh 即可", "~/.cache/<项目>/${NAME}/*.sh"],
    ["工作流表达式", "run: bash ~/.cache/${{ github.sha }}/run.sh --all", "~/.cache/${{ github.sha }}/run.sh"],
    ["后面紧跟汉字", "跑~/bin/run.sh然后继续", "~/bin/run.sh"],
    ["句末英文句点", "Run ~/bin/run.sh.", "~/bin/run.sh"],
    ["带行号", "见 ~/bin/run.ts:12", "~/bin/run.ts"],
    ["绝对路径里的账号是变量", "跑 /home/$USER/bin/tool", "/home/$USER/bin/tool"],
    ["放行目录藏在花括号里往外跳", "跑 ~/.local/share/orca-board-shims/{a,../../b}.sh", "~/.local/share/orca-board-shims/{a,../../b}.sh"],
  ])("报出来：%s", (...[, line, path]) => {
    expect(paths(line)).toEqual([path]);
  });

  it.each([
    ["脚本扩展名在目录名上", "见 ~/projects/next.js/README.md"],
    ["扩展名后面还有扩展名", "备份在 ~/bin/run.sh.bak"],
    ["依赖目录里的缓存", "见 node_modules/.cache/tool/run.js"],
    ["家目录下一级是空的", "家目录 /home/alice/ 下面"],
    ["绝对路径写的 orca 本身", "跑 /home/alice/.local/bin/orca serve"],
  ])("不报：%s", (...[, line]) => {
    expect(paths(line)).toEqual([]);
  });

  it("放行的后面紧跟着不放行的，后一个照样报", () => {
    expect(paths("node ~/.local/share/orca-board-shims/current/a.mjs && ~/b.sh")).toEqual(["~/b.sh"]);
  });

  // 列指向变量的 $，跟整段包在引号里时一样；开头那个引号不算路径。
  it.each([
    '$HOME"/x.sh',
    '${HOME}"/bin/x.sh',
    '$XDG_CACHE_HOME"/x.sh',
    '${XDG_CACHE_HOME}"/orca-board/x.sh',
    '${XDG_CACHE_HOME:-$HOME/.cache}"/x.sh',
    '$XDG_DATA_HOME"/orca-board-shims/../x.sh',
    '${XDG_DATA_HOME:-$HOME/.local/share}"/orca-board-shims-old/x.mjs',
  ])('引号在变量后面就收，照样报："%s', (path) => {
    expect(findExternalScriptPaths(`跑 bash "${path} --all`)).toEqual([{ column: 9, path }]);
  });

  it("写在别的字符串里、引号带反斜杠，照样报", () => {
    expect(paths('text = "跑 \\"$HOME\\"/bin/x.sh"')).toEqual(['$HOME\\"/bin/x.sh']);
  });

  it.each([
    'ls "$HOME"/scripts/',
    'cat "$HOME"/.config/orca-board/config.toml',
    'cd "${XDG_CACHE_HOME:-$HOME/.cache}"/orca-board',
    'echo "$HOME" && node tools/x.ts',
    'node "$XDG_DATA_HOME"/orca-board-shims/current/owner-quote.mjs',
    'node "${XDG_DATA_HOME:-$HOME/.local/share}"/orca-board/../orca-board-shims/current/a.mjs',
  ])("引号在变量后面就收，但没有脚本扩展名或在放行名单里，不报：%s", (line) => {
    expect(paths(line)).toEqual([]);
  });
});
