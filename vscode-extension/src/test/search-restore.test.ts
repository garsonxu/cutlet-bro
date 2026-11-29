// 面板重新加载后，搜索框要带回上次的搜索词。
//
// 现象：搜过一次再让面板重载（Reload Window，或收起面板一段时间再打开），搜索框是空的，列表却还停在上次的
// 搜索结果、旁边显示「N hits」，看起来像历史会话丢了。原因：searchQuery 存在扩展进程里，面板重载时不清；
// 但 renderShell() 新建的搜索框没把它填回去。两条重建路径（resolveWebviewView 新建视图、postData 回执超时
// 重注入）都走 renderShell()，所以这里直接调它。搜索词是用户敲的任意字符串，进属性要经 esc()。

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { installVscodeStub } from "./_stub";
import { loadExtension, makeHome } from "./_fixture";

makeHome();
const ctl = installVscodeStub();
ctl.config["columns"] = [];
ctl.config["locale"] = "zh";
const ext = loadExtension();

/** 取出骨架里搜索框那一个标签。 */
function searchInput(html: string): string {
  const m = html.match(/<input id="search"[^>]*>/);
  assert.ok(m, "骨架里应有搜索框");
  return m![0];
}

test("没有搜索词时，搜索框的值为空", () => {
  ext.setSearchQuery(null);
  assert.match(searchInput(ext.renderShell()), /value=""/);
});

test("有搜索词时，重建的骨架把它填回搜索框", () => {
  ext.setSearchQuery("更新");
  try {
    assert.match(searchInput(ext.renderShell()), /value="更新"/);
  } finally { ext.setSearchQuery(null); }
});

test("搜索词里的引号和尖括号经转义，不能跳出属性", () => {
  ext.setSearchQuery('a"><script>x</script>');
  try {
    const tag = searchInput(ext.renderShell());
    assert.match(tag, /value="a&quot;&gt;&lt;script&gt;x&lt;\/script&gt;"/);
    assert.ok(!tag.includes("<script>"));
  } finally { ext.setSearchQuery(null); }
});
