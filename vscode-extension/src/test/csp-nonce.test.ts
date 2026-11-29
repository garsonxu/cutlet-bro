// 两个 webview 的 CSP 闸 —— 防「调试时顺手把 'unsafe-inline' 加回去」。
//
// 背景： 把**主看板**（extension.ts 的 renderShell）的 script-src 从
// 'unsafe-inline' 收窄成 nonce 白名单，但**协作树**（collabView.ts 的 shell）那半边
// 当时没跟上，仓里出现「一半上锁一半敞着」的状态，很容易让人以为已经收干净了。
// 两边现在都是 nonce，这组断言把它钉住。
//
// 为什么值得钉：'unsafe-inline' 放行**任何**内联脚本，而这两个文件都有几十处把会话
// 标题 / 项目路径 / agent 名拼进 innerHTML —— 安全性全靠每个调用点都记得转义。收窄成
// nonce 之后，哪天漏了一处转义，注进来的脚本也跑不起来。这是纵深防御，回退它不会有
// 任何测试变红、也不会有任何界面症状，所以只能靠这种源码级断言守。
//
// ⚠️ 换 CSP 最常见的翻车点是**内联事件处理器**（onclick= 之类）：nonce **不放行**它们，
// 加一个进去，界面会静默失灵而不是报错。所以下面第三组专门扫这个。
//
// 这里刻意扫**源码文本**而不是调 shell()/renderShell()：那两个函数一个要 webview 实例、
// 一个依赖模块级单例，为一条 CSP 断言把它们拆开不划算；而 CSP 字符串是字面量，
// 扫文本既够用又不会假绿。

import { test } from "node:test";
import { strict as assert } from "node:assert";
import * as fs from "fs";
import * as path from "path";

import { findExtensionRoot } from "./_fixture";

const SRC = path.join(findExtensionRoot(), "src");
const FILES = [
  { name: "extension.ts", label: "主看板" },
  { name: "collabView.ts", label: "协作树" },
];

/** 取出 CSP meta 标签里 content="..." 的内容。
 *
 * ⚠️ **必须先锚到 meta 标签再往里找指令**，不能直接全文 match /style-src([^;"]*)/ ——
 * 源码注释里就写着「style-src 那半保持 'unsafe-inline' 不动」，全文匹配会命中那句注释，
 * 于是无论 CSP 改成什么断言都恒绿。第一版就是这么写的，负对照当场抓到（把 style-src
 * 真收窄了测试却全过）。这条注释别删，它是那次的守卫。 */
function cspContent(text: string, file: string): string {
  const m = text.match(/http-equiv="Content-Security-Policy"[\s\S]{0,200}?content="([^"]*)"/);
  assert.ok(m, `${file}: 没找到 CSP meta 标签 —— 结构被改动过？`);
  return m[1];
}

/** 从 CSP content 里取某条指令的值（到下一个分号为止）。 */
function directive(text: string, file: string, name: string): string {
  const m = cspContent(text, file).match(new RegExp(`${name}([^;]*)`));
  assert.ok(m, `${file}: CSP 里没有 ${name} 指令`);
  return m[1];
}

const scriptSrc = (text: string, file: string) => directive(text, file, "script-src");

for (const { name, label } of FILES) {
  const text = fs.readFileSync(path.join(SRC, name), "utf8");

  test(`${label}(${name}): script-src 不含 'unsafe-inline'`, () => {
    assert.ok(
      !scriptSrc(text, name).includes("'unsafe-inline'"),
      `${name} 的 script-src 又出现 'unsafe-inline' —— 那等于放行任何内联脚本，` +
      "请改回 nonce 白名单（style-src 那半可以保留 'unsafe-inline'）",
    );
  });

  test(`${label}(${name}): script-src 用 nonce 白名单`, () => {
    assert.match(scriptSrc(text, name), /'nonce-\$\{nonce\}'/, `${name} 的 script-src 应为 'nonce-\${nonce}'`);
  });

  test(`${label}(${name}): 每个 <script 标签都带 nonce`, () => {
    // 【`i` 不能去掉】HTML 标签名大小写不敏感，`<SCRIPT>` 一样会被浏览器执行。
    // 少了 `i`，有人哪天写成大写就从这道闸底下溜过去 —— CodeQL 的 js/bad-tag-filter
    // 在 上把这条报成 high，报得对：闸不该比它要拦的东西还严格。
    const tags = text.match(/<script[^>]*>/gi) || [];
    assert.ok(tags.length > 0, `${name} 里没有 <script 标签？`);
    for (const tag of tags) {
      assert.ok(
        tag.includes('nonce="${nonce}"'),
        `${name} 有个 <script 没带 nonce：${tag} —— CSP 会静默拒绝它，页面表现是白板不报错`,
      );
    }
  });

  test(`${label}(${name}): 没有内联事件处理器`, () => {
    // nonce 不放行 inline handler。写了不会报错，只会点了没反应 —— 最难查的那种。
    const m = text.match(/\son(?:click|change|input|submit|load|error|mouse[a-z]+|key[a-z]+)\s*=/gi);
    assert.equal(
      m, null,
      `${name} 出现内联事件处理器 ${JSON.stringify(m)} —— nonce CSP 不放行它们，` +
      "请改成 addEventListener 或事件委托",
    );
  });

  test(`${label}(${name}): 没有 eval / new Function / javascript: URL`, () => {
    const m = text.match(/\beval\(|\bnew Function\b|javascript:/g);
    assert.equal(m, null, `${name} 出现 ${JSON.stringify(m)} —— nonce CSP 同样不放行`);
  });
}

// style-src 保留 'unsafe-inline' 是**有意的**（两个页面都有大量内联 style，收它会全花）。
// 钉住它，免得有人看到上面几条就顺手把 style-src 也收了，然后满屏没样式。
for (const { name, label } of FILES) {
  test(`${label}(${name}): style-src 仍保留 'unsafe-inline'（有意为之）`, () => {
    const text = fs.readFileSync(path.join(SRC, name), "utf8");
    assert.ok(
      directive(text, name, "style-src").includes("'unsafe-inline'"),
      `${name} 的 style-src 被收窄了 —— 页面里有大量内联 style，收它会导致满屏无样式。` +
      "这一条不是笔误，是有意保留的。",
    );
  });
}
