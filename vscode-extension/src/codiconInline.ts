// codicon 样式表连同字体内联成一段 <style>（0.11.9）。
//
// 为什么不再用 <link href="media/codicon.css">：webview 页面被整份重建时（extension.ts 的判活
// 重注入，或 VS Code 自己重挂 iframe）要重新去取 css 和 ttf 两个文件。取失败过（2026-10-05 实测
// 两次：文字、颜色、圆点都在，按钮和徽章的 codicon 图标全空），浏览器不会再取，只能 Reload Window。
// 没抓到失败的是样式表还是字体：面板里的报错只进它自己的开发者工具。当时那一行的「✎!」照常显示，
// 它是文字字符（.rename-lost），不走 codicon，不能拿来判断。两样都内联成一段 <style>、字体换成
// data: URI 之后，页面里没有任何要另取的文件，不存在取失败这回事。代价是每份页面多约 200KB 字符串，页面只在载入和
// 重注入时设一次，数据帧照旧走 postMessage。
//
// 两个 webview（主看板、协作树）共用。CSP 的 font-src 要放行 data:。

import * as fs from "fs";
import * as path from "path";

const cache = new Map<string, string>();

/** 扩展根目录下 media/codicon.css 的内容，字体换成 data: URI。读一次缓存住。 */
export function codiconStyle(extRoot = path.join(__dirname, "..")): string {
  const hit = cache.get(extRoot);
  if (hit) return hit;
  const dir = path.join(extRoot, "media");
  const css = fs.readFileSync(path.join(dir, "codicon.css"), "utf8");
  const ttf = fs.readFileSync(path.join(dir, "codicon.ttf")).toString("base64");
  // 上游写法是 url("./codicon.ttf?<hash>")。换不上就抛：留着相对路径的话它会相对 webview 页面解析，
  // 图标照样空，而且没人知道 —— 升级 @vscode/codicons 改了写法时要在这里当场暴露。
  const out = css.replace(/url\((["']?)\.\/codicon\.ttf[^)"']*\1\)/, `url("data:font/truetype;base64,${ttf}")`);
  if (out === css) throw new Error("codicon.css 里找不到 ./codicon.ttf 的 url()，内联失败");
  cache.set(extRoot, out);
  return out;
}
