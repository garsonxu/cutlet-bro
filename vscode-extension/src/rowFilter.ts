// 搜索框「边敲边筛」的纯逻辑（0.11.5）：给定看板上按文档顺序排好的行和查询串，算出每一行
// 该显示（hit）、该藏（miss）还是不动（""）。
//
// 官方侧边栏的搜索是在已经加载的会话列表里按标题过滤，边敲边筛，不读文件；鸡排哥原来只有
// 回车那一条路（起 Python 全扫历史，见 session_state.iter_sessions 的 grep）。这里补上前一种，
// 只筛本页已有的行；回车仍走全历史搜索，找不在看板上的老会话。
//
// **这个函数会被原样塞进 webview 脚本**（extension.ts 用 filterMarks.toString() 注入），所以它
// 必须自给自足：不引用本文件以外的任何名字，函数体里不写模板字符串和反引号；tsconfig 的
// target 是 ES2020，编译产物里不会冒出 TS 的辅助函数。放在独立模块而不是直接写进 webview
// 脚本，是为了能像普通模块一样测（row-filter.test.ts），不必对模板字符串做源码切片。
//
// 口径同 Python 的 grep：标题 / 项目目录，不分大小写的子串；会话ID按前缀（0.11.26：UUID列显示的是前8位，
// 复制过来就能对上，前缀也不会让短串在UUID中间随机命中）。少了 cwd 一项 —— 行上没有它。

export type FilterKind = "head" | "row" | "agent" | "other";
/** 树头、plan行、收起行、「单独的会话」头不进来：边敲边筛只管组头、会话行和跟着它的 agent 行，其余的留给调用方，不标。 */
export interface FilterRow { kind: FilterKind; title: string; proj: string; sid?: string }
export type FilterMark = "" | "hit" | "miss";

/** 一行会话的文字命中。同样原样注入 webview，必须自给自足。 */
export function rowTextHit(r: FilterRow, needle: string): boolean {
  return (r.title || "").toLowerCase().includes(needle)
    || (r.proj || "").toLowerCase().includes(needle)
    || (r.sid || "").toLowerCase().startsWith(needle);
}

/** 每一行的标记与命中的会话行数。查询为空时全部是 ""（不动），调用方据此摘掉 class。
 *  - 会话行（row）：标题或项目目录含查询、或会话ID以查询开头 → hit，否则 miss；
 *  - agent 行（agent）：跟它上面最近的那一行走（▸N 展开出来的子行不能孤零零露在外面）；
 *  - 组头（head）：组里没有一行 hit 就 miss，否则不动（照常显示，收起与否由折叠态决定）；
 *  - 其余行（other，如空段的占位行）：筛选时一律 miss。 */
export function filterMarks(rows: FilterRow[], q: string): { marks: FilterMark[]; hits: number } {
  const needle = (q || "").trim().toLowerCase();
  const marks: FilterMark[] = rows.map(() => "");
  if (!needle) return { marks, hits: 0 };
  let hits = 0;
  let prev: FilterMark = "miss";
  let head = -1;
  let headHit = false;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.kind === "head") {
      if (head >= 0 && !headHit) marks[head] = "miss";
      head = i;
      headHit = false;
      prev = "miss";
    } else if (r.kind === "row") {
      const hit = rowTextHit(r, needle);
      marks[i] = hit ? "hit" : "miss";
      if (hit) { hits++; headHit = true; }
      prev = marks[i];
    } else if (r.kind === "agent") {
      marks[i] = prev;
    } else {
      marks[i] = "miss";
    }
  }
  if (head >= 0 && !headHit) marks[head] = "miss";
  return { marks, hits };
}
