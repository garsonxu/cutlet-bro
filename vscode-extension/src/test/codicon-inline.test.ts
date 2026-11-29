// codicon 内联（0.11.9）的回归守卫。
//
// 背景：两个 webview 原来用 <link href="media/codicon.css"> 另取样式表和字体。页面整份重建时
// 再取一次，取失败过，codicon 图标全空，只能 Reload Window。
// 现在样式表连同字体内联进页面，页面里没有要另取的文件。下面几条守住「真的内联了」：
// 字体换成了 data: URI、页面里不再有外链样式表、CSP 放行 data: 字体。

import { test } from "node:test";
import { strict as assert } from "node:assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { findExtensionRoot } from "./_fixture";
import { codiconStyle } from "../codiconInline";

const ROOT = findExtensionRoot();
const src = (f: string) => fs.readFileSync(path.join(ROOT, "src", f), "utf8");

test("字体换成 data: URI，内容就是 media/codicon.ttf，样式表里不再引用相对路径的 ttf", () => {
  const css = codiconStyle(ROOT);
  const ttf = fs.readFileSync(path.join(ROOT, "media", "codicon.ttf")).toString("base64");
  assert.ok(css.includes(`url("data:font/truetype;base64,${ttf}")`), "字体没换成 data: URI");
  assert.doesNotMatch(css, /\.\/codicon\.ttf/, "还留着相对路径的 ttf：它会相对 webview 页面解析，取不到");
  assert.match(css, /\.codicon-close:before/, "图标的字形规则丢了");
});

test("样式表里找不到 ttf 的 url() 就当场抛，不静默留一个取不到的相对路径", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cutlet-codicon-"));
  fs.mkdirSync(path.join(dir, "media"));
  fs.writeFileSync(path.join(dir, "media", "codicon.css"), "@font-face { font-family: codicon; src: url(\"codicon.woff2\"); }");
  fs.writeFileSync(path.join(dir, "media", "codicon.ttf"), "x");
  assert.throws(() => codiconStyle(dir), /内联失败/);
});

test("两个 webview 都不再外链 codicon 样式表，CSP 的 font-src 放行 data:", () => {
  for (const f of ["extension.ts", "collabView.ts"]) {
    const s = src(f);
    assert.doesNotMatch(s, /<link rel="stylesheet"/, `${f} 还在外链样式表`);
    assert.match(s, /<style>\$\{codiconStyle\(\)\}<\/style>/, `${f} 没有内联 codicon`);
    assert.match(s, /font-src data:;/, `${f} 的 CSP 没放行 data: 字体，内联的字体会被静默拦下`);
  }
});
