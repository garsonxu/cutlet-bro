// 跑测试前清掉 out/。
//
// **为什么非清不可**：`tsc` 不清 outDir，而 `npm test` 跑的是 `node --test out/test/*.test.js`
// ——吃的是编译产物，不是源码。源码里删掉一个测试文件，它的陈旧 `.js` 还留在 out/test/ 里，
// 于是继续被跑。两个方向都会骗人：
//   - 假红：已删除的测试拿现在的源码跑，报出根本不存在的失败
// （2026-09-04 实撞： 删了 tab-title.test.ts，out/ 里那份还在，本地 113 条 8 红，
//      而 CI 干净检出是 105 条全绿）
//   - 假绿：把测试从源码删掉，陈旧 `.js` 照跑照过 —— **你以为还有覆盖，其实没有**
//
// **为什么是独立文件而不是 package.json 里一行 `node -e "..."`**：那种写法要在 JSON 里嵌
// 双引号、再让它活着穿过 Windows 的 cmd.exe。实测 cmd 与 PowerShell 都能原样透传这段载荷，
// 但整条链（npm → cmd.exe → node.exe 的 argv 解析）在没有 Windows + Node 的机器上验不了。
// 独立文件里一个引号都不用嵌，跨平台无需验证即成立 —— 与其测一个能消掉的风险，不如消掉它。
//
// CI 是干净检出、本来就没有 out/，所以这条护的是本地开发者。

import { rmSync } from "node:fs";

rmSync("out", { recursive: true, force: true });
