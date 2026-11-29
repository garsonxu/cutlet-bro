// 会话图：编辑器标签页里的节点图。一棵树一块，接力往右、派出去的线往下，
// 卡片写标题、状态、花费与上下文。看板的树头图标和行上右键「在会话图里显示」都打开它（同一个标签页复用），
// 收会话ID定位到那棵树。叫「会话图」不叫「节点图」：Agent Trace面板（collabView.ts）已经有一种叫「节点图」的视觉。
//
// 分工同车道图：结构（哪些树、树里露出哪些节点、哪一棒是主线、卡片里写什么）由宿主算，见 extension.ts 的
// graphModel；这里只放页面，和两个会被原样塞进 webview 脚本的纯函数（graphLayout 摆位置、graphEdge 画边，
// 写法同 laneDraw.ts：自给自足，不引用本文件以外的名字，函数体里不写模板字符串和反引号）。
// 摆法照原型 node.html：主线（接力的下一棒里子树最近有动静的那一棒）同一行往右，别的子节点各起一行往下。

import { codiconStyle } from "./codiconInline";

/** 一个节点：会话，或收起来的那一行（run 接力 / lines 派出的线）。卡片的类、悬停提示与内容由宿主渲染好。 */
export interface GNode {
  id: string;
  k: string;
  /** 父节点 id，树根为空 */
  p: string;
  /** 进来的边：relay / branch / takeover */
  e: string;
  /** 主线：父节点的接力下一棒里子树最近有动静的那一棒，摆在父节点同一行 */
  m: boolean;
  cls: string;
  tip: string;
  html: string;
}
export interface GTree {
  id: string;
  /** 有没了结的会话：排在前面、默认展开；全了结的树收在「已了结的树」底下、默认收起 */
  open: boolean;
  head: string;
  nodes: GNode[];
}
export interface GLayout {
  heads: Record<string, number>;
  pos: Record<string, { x: number; y: number }>;
  /** 「已了结的树」那条分隔的纵坐标，没有为 -1 */
  sect: number;
  W: number;
  H: number;
}
export interface GDims { cw: number; ch: number; gx: number; gy: number; head: number; tgap: number; pad: number; sect: number }
export const G_DIMS: GDims = { cw: 212, ch: 48, gx: 48, gy: 14, head: 32, tgap: 26, pad: 24, sect: 30 };

/** 摆位置：树按给定的顺序往下排，每棵先一行树头；收起的树只占树头。 */
export function graphLayout(trees: GTree[], shut: Record<string, boolean>, C: GDims): GLayout {
  const heads: Record<string, number> = {};
  const pos: Record<string, { x: number; y: number }> = {};
  let y = C.pad, W = 0, sect = -1;
  for (const T of trees) {
    if (!T.open && sect < 0) { sect = y; y += C.sect; }
    heads[T.id] = y;
    y += C.head;
    if (!shut[T.id] && T.nodes.length) {
      const ids: Record<string, boolean> = {};
      for (const n of T.nodes) ids[n.id] = true;
      const kids: Record<string, GNode[]> = {};
      let root = T.nodes[0];
      for (const n of T.nodes) {
        if (n.p && ids[n.p]) (kids[n.p] = kids[n.p] || []).push(n);
        else root = n;
      }
      const rowEnd: number[] = [];
      const cell: Record<string, number[]> = {};
      let cols = 0;
      const place = (v: GNode, col: number, row: number): void => {
        if (cell[v.id]) return;
        cell[v.id] = [col, row];
        rowEnd[row] = Math.max(rowEnd[row] === undefined ? -1 : rowEnd[row], col);
        cols = Math.max(cols, col + 1);
        const ks = kids[v.id] || [];
        const prim = ks.filter((k) => k.m)[0];
        if (prim) place(prim, col + 1, row);
        for (const k of ks) {
          if (k === prim) continue;
          let r = row + 1;
          while ((rowEnd[r] === undefined ? -1 : rowEnd[r]) >= col + 1) r++;
          place(k, col + 1, r);
        }
      };
      place(root, 0, 0);
      for (const id in cell) pos[id] = { x: C.pad + cell[id][0] * (C.cw + C.gx), y: y + cell[id][1] * (C.ch + C.gy) };
      y += rowEnd.length * (C.ch + C.gy) - C.gy;
      W = Math.max(W, C.pad * 2 + cols * (C.cw + C.gx) - C.gx);
    }
    y += C.tgap;
  }
  return { heads, pos, sect, W: Math.max(W, C.pad * 2 + C.cw), H: y + C.pad };
}

/** 父卡片右缘中点 → 子卡片左缘中点。同一行画直线；换行时在两列之间的空当拐两个圆角。 */
export function graphEdge(p: { x: number; y: number }, v: { x: number; y: number }, C: GDims): string {
  const x1 = p.x + C.cw, y1 = p.y + C.ch / 2, x2 = v.x, y2 = v.y + C.ch / 2;
  if (Math.abs(y1 - y2) < 1) return "M" + x1 + "," + y1 + " H" + x2;
  const xm = x1 + C.gx / 2, r = 7;
  return "M" + x1 + "," + y1 + " H" + (xm - r) + " Q" + xm + "," + y1 + " " + xm + "," + (y1 + r) + " V" + (y2 - r)
    + " Q" + xm + "," + y2 + " " + (xm + r) + "," + y2 + " H" + x2;
}

/** 页面里的文字（extension.ts 的 STR 表按语言取好再传进来）。 */
export interface GraphText {
  title: string; fit: string; fitTip: string; zin: string; zout: string; all: string; allOff: string; allTip: string;
  relay: string; branch: string; takeover: string; hint: string; empty: string; closedTrees: string;
}

/** 整张页面。状态色的几条与看板样式表里的 `.s-*` 同色（session-graph.test.ts 逐个比对），改那边要一起改。 */
export function graphHtml(S: GraphText, nonce: string): string {
  const C = JSON.stringify(G_DIMS);
  const T = JSON.stringify(S).replace(/</g, "\\u003c");
  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; style-src 'unsafe-inline'; font-src data:; script-src 'nonce-${nonce}';">
<style>${codiconStyle()}</style>
<style>
  :root { --c-relay: var(--vscode-descriptionForeground, #8c8c8c); --c-branch: var(--vscode-charts-purple, #ad80d7); }
  html, body { height: 100%; margin: 0; }
  body { display: flex; flex-direction: column; font-family: var(--vscode-font-family); font-size: 13px;
         color: var(--vscode-foreground); background: var(--vscode-editor-background); overflow: hidden; }
  .bar { display: flex; align-items: center; gap: 8px; padding: 8px 14px; flex: 0 0 auto;
         border-bottom: 1px solid var(--vscode-panel-border, #2b2b2b); font-size: 12px; white-space: nowrap; }
  .bar .ttl { display: inline-flex; align-items: center; gap: 6px; font-weight: 600; margin-right: 6px; }
  .btn { display: inline-flex; align-items: center; gap: 5px; height: 24px; padding: 0 8px; border-radius: 4px; cursor: pointer;
         font: inherit; color: var(--vscode-foreground); background: transparent; border: 1px solid var(--vscode-button-border, #3c3c3c); }
  .btn:hover { background: var(--vscode-toolbar-hoverBackground, #ffffff14); }
  .zoomv { min-width: 34px; text-align: center; color: var(--vscode-descriptionForeground); }
  .legend { display: inline-flex; gap: 12px; margin-left: 8px; color: var(--vscode-descriptionForeground); }
  .legend i.ln { display: inline-block; width: 18px; height: 0; border-top: 1.6px solid var(--c-relay); vertical-align: middle; margin-right: 4px; }
  .legend i.ln.branch { border-color: var(--c-branch); }
  .legend i.ln.takeover { border-top-style: dashed; }
  .grow { flex: 1 1 auto; }
  .hint { color: var(--vscode-descriptionForeground); }
  @media (max-width: 760px) { .legend, .hint { display: none; } }
  #view { position: relative; flex: 1 1 auto; overflow: hidden; cursor: grab; }
  #view.drag { cursor: grabbing; }
  #world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
  #edges { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
  #empty { padding: 24px; color: var(--vscode-descriptionForeground); }
  .e { fill: none; stroke-width: 1.5; }
  .e.relay { stroke: var(--c-relay); }
  .e.branch { stroke: var(--c-branch); }
  .e.takeover { stroke: var(--c-relay); stroke-dasharray: 3 3; }
  .e.pill { stroke-dasharray: 0 4; stroke-linecap: round; stroke-width: 2.2; }
  .card { position: absolute; box-sizing: border-box; width: ${G_DIMS.cw}px; height: ${G_DIMS.ch}px; border-radius: 6px; padding: 6px 9px 0;
          background: var(--vscode-editorWidget-background, #252526); border: 1px solid var(--vscode-widget-border, #36383a);
          cursor: pointer; }
  .card:hover, .card.sel { border-color: var(--vscode-focusBorder, #3994bc); box-shadow: 0 0 0 1px var(--vscode-focusBorder, #3994bc); }
  .card.done .tt, .card.done .l2 { opacity: .6; }
  .card .l1 { display: flex; align-items: center; gap: 6px; height: 18px; }
  .card .tt { flex: 1 1 auto; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .card .l2 { display: flex; gap: 8px; margin: 3px 0 0 14px; font-size: 11px; color: var(--vscode-descriptionForeground);
              white-space: nowrap; overflow: hidden; }
  .card .l2 .pos { margin-left: auto; }
  .card.pill { border-style: dashed; background: transparent; }
  .card.pill .tt { color: var(--vscode-descriptionForeground); }
  .card.pill .l2 { margin-left: 19px; }
  .card .folds { position: absolute; top: -9px; right: 8px; display: flex; gap: 4px; }
  .card .fold { font-size: 11px; line-height: 16px; padding: 0 6px; border-radius: 8px;
                background: var(--vscode-editorWidget-background, #252526); border: 1px solid var(--vscode-widget-border, #45474a);
                color: var(--vscode-descriptionForeground); }
  .card .fold:hover { color: var(--vscode-foreground); }
  .card .rep { display: inline-flex; color: var(--vscode-descriptionForeground); }
  .card .rep.unread, .card .rep.changed { color: #d97757; }
  .card .rep.fallback { color: var(--vscode-editorWarning-foreground, #cca700); }
  .card .rep .codicon { font-size: 13px; }
  /* 0.14.0到0.27.x悬停或选中一张卡片，它的上下游以外压到 .14，别的树几乎看不见、鼠标划过时一闪一闪；0.28.0删了，
     选中只靠卡片的蓝框 */
  /* 圆点：形状与看板同一套类（dotSpec），颜色按状态。与看板样式表里的 .s-* 同色，改那边要一起改 */
  .dot { flex: 0 0 auto; box-sizing: border-box; width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
  .dot.ring { background: transparent; border: 1.5px solid currentColor; }
  .dot.idle { color: var(--vscode-descriptionForeground); opacity: .4; }
  .dot.unread { background: #d97757; color: #d97757; opacity: 1; }
  .card.s-INTERRUPTED .l1 { color: var(--vscode-errorForeground, #f85149); }
  .card.s-THINKING_STALL .l1, .card.s-STALLED .l1 { color: var(--vscode-editorWarning-foreground, #cca700); }
  .card.s-AWAIT_PERM .l1, .card.asking .l1 { color: #3b82f6; }
  .card.s-RUN .l1 { color: #89d185; }
  .card .l1 .tt { color: var(--vscode-foreground); }
  .thead { position: absolute; display: flex; align-items: baseline; gap: 10px; height: 24px; cursor: pointer; white-space: nowrap; max-width: 1100px; }
  .thead .tw { align-self: center; transition: transform .12s; color: var(--vscode-descriptionForeground); }
  .thead.shut .tw { transform: rotate(-90deg); }
  .thead .nm { font-weight: 600; overflow: hidden; text-overflow: ellipsis; max-width: 460px; }
  .thead .meta { font-size: 11px; color: var(--vscode-descriptionForeground); }
  .thead .meta b { color: var(--vscode-foreground); font-weight: 600; }
  .thead.donet .nm { font-weight: 400; color: var(--vscode-descriptionForeground); }
  .thead.focus .nm { color: var(--vscode-textLink-foreground, #3794ff); }
  .sect { position: absolute; font-size: 11px; color: var(--vscode-descriptionForeground);
          border-top: 1px solid var(--vscode-panel-border, #2b2b2b); padding-top: 8px; }
  /* 红绿灯配色（0.39.0），同看板样式表末尾那段：黄 = 在跑，绿 = 跑完了（暗 = 看过了），红 = 要你介入 */
  body.scheme-traffic .dot.idle { color: #89d185; }
  body.scheme-traffic .dot.unread { background: #89d185; color: #89d185; }
  body.scheme-traffic .card.s-RUN .l1 { color: var(--vscode-editorWarning-foreground, #cca700); }
  body.scheme-traffic .card.s-AWAIT_PERM .l1, body.scheme-traffic .card.asking .l1,
  body.scheme-traffic .card.s-THINKING_STALL .l1, body.scheme-traffic .card.s-STALLED .l1 { color: var(--vscode-errorForeground, #f85149); }
  body.scheme-traffic .card .rep.unread, body.scheme-traffic .card .rep.changed { color: #89d185; }
</style></head>
<body>
  <div class="bar">
    <span class="ttl"><i class="codicon codicon-type-hierarchy"></i><span id="ttl"></span></span>
    <button class="btn" id="fit"><i class="codicon codicon-screen-full"></i><span id="fitT"></span></button>
    <button class="btn" id="zout"><i class="codicon codicon-zoom-out"></i></button>
    <span class="zoomv" id="zv">100%</span>
    <button class="btn" id="zin"><i class="codicon codicon-zoom-in"></i></button>
    <button class="btn" id="all"><i class="codicon codicon-unfold"></i><span id="allT"></span></button>
    <span class="legend" id="legend"></span>
    <span class="grow"></span>
    <span class="hint" id="hint"></span>
  </div>
  <div id="view"><div id="world"><svg id="edges"></svg><div id="cards"></div></div><div id="empty" hidden></div></div>
<script nonce="${nonce}">
(function () {
  "use strict";
  const vscode = acquireVsCodeApi();
  const C = ${C};
  const S = ${T};
  ${graphLayout.toString()}
  ${graphEdge.toString()}
  const $ = (id) => document.getElementById(id);
  const view = $("view"), world = $("world"), svg = $("edges"), cards = $("cards");
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  $("ttl").textContent = S.title; $("fitT").textContent = S.fit; $("fit").title = S.fitTip;
  $("zin").title = S.zin; $("zout").title = S.zout; $("all").title = S.allTip; $("hint").textContent = S.hint;
  $("legend").innerHTML = '<span><i class="ln"></i>' + esc(S.relay) + '</span><span><i class="ln branch"></i>' + esc(S.branch)
    + '</span><span><i class="ln takeover"></i>' + esc(S.takeover) + '</span>';
  // 开合：收起行的展开（fold，键同看板）与「全部展开」交给宿主重算；整棵树的收起（shut）只在页面里
  const st = vscode.getState() || {};
  let fold = st.fold || {}, all = !!st.all, shut = st.shut || {};
  let trees = [], L = null, selId = null, focusTree = null;
  const save = () => vscode.setState({ fold, all, shut, k, tx, ty });
  const isShut = (T) => (T.id in shut ? shut[T.id] : !T.open);
  function render() {
    const sh = {};
    for (const T of trees) sh[T.id] = isShut(T);
    L = graphLayout(trees, sh, C);
    let e = "", c = "";
    if (L.sect >= 0) c += '<div class="sect" style="left:' + C.pad + 'px;top:' + L.sect + 'px;width:' + (L.W - C.pad * 2) + 'px">' + esc(S.closedTrees) + '</div>';
    for (const T of trees) {
      c += '<div class="thead' + (sh[T.id] ? " shut" : "") + (T.open ? "" : " donet") + (T.id === focusTree ? " focus" : "")
        + '" data-tree="' + esc(T.id) + '" style="left:' + C.pad + 'px;top:' + L.heads[T.id] + 'px">' + T.head + '</div>';
      if (sh[T.id]) continue;
      for (const n of T.nodes) {
        const at = L.pos[n.id];
        if (!at) continue;
        if (n.p && L.pos[n.p]) {
          const pk = T.nodes.find((x) => x.id === n.p);
          const pill = n.k !== "s" || (pk && pk.k !== "s") ? " pill" : "";
          e += '<path class="e ' + (n.e || "relay") + pill + '" data-a="' + esc(n.p) + '" data-b="' + esc(n.id) + '" d="' + graphEdge(L.pos[n.p], at, C) + '"/>';
        }
        c += '<div class="' + n.cls + '" data-v="' + esc(n.id) + '" data-k="' + esc(n.k) + '" style="left:' + at.x + 'px;top:' + at.y
          + 'px" title="' + esc(n.tip) + '">' + n.html + '</div>';
      }
    }
    svg.setAttribute("width", String(L.W)); svg.setAttribute("height", String(L.H));
    svg.innerHTML = e; cards.innerHTML = c;
    world.style.width = L.W + "px"; world.style.height = L.H + "px";
    $("empty").hidden = trees.length > 0;
    $("empty").textContent = S.empty;
    $("allT").textContent = all ? S.allOff : S.all;
    highlight();
  }
  function highlight() {
    for (const el of cards.querySelectorAll(".card")) el.classList.toggle("sel", !!selId && el.dataset.v === selId);
  }
  // —— 平移缩放 ——
  let k = st.k || 1, tx = st.tx || 0, ty = st.ty || 0;
  const apply = () => { world.style.transform = "translate(" + tx + "px," + ty + "px) scale(" + k + ")"; $("zv").textContent = Math.round(k * 100) + "%"; };
  function zoomAt(nk, cx, cy) { nk = Math.max(0.15, Math.min(2, nk)); tx = cx - (cx - tx) * nk / k; ty = cy - (cy - ty) * nk / k; k = nk; apply(); save(); }
  view.addEventListener("wheel", (ev) => {
    ev.preventDefault();
    const r = view.getBoundingClientRect();
    if (ev.ctrlKey || ev.metaKey) zoomAt(k * Math.exp(-ev.deltaY * 0.002), ev.clientX - r.left, ev.clientY - r.top);
    else { tx -= ev.shiftKey ? ev.deltaY : ev.deltaX; ty -= ev.shiftKey ? 0 : ev.deltaY; apply(); save(); }
  }, { passive: false });
  let drag = null;
  view.addEventListener("pointerdown", (ev) => {
    if (ev.target.closest(".card, .thead")) return;
    drag = { x: ev.clientX, y: ev.clientY, tx, ty }; view.classList.add("drag"); view.setPointerCapture(ev.pointerId);
  });
  view.addEventListener("pointermove", (ev) => { if (drag) { tx = drag.tx + ev.clientX - drag.x; ty = drag.ty + ev.clientY - drag.y; apply(); } });
  view.addEventListener("pointerup", () => { if (drag) save(); drag = null; view.classList.remove("drag"); });
  $("fit").onclick = () => {
    // 按宽度适配：整张图往往很高，连高度一起塞进窗口会缩到看不清；上下靠滚轮
    const r = view.getBoundingClientRect();
    k = Math.max(0.15, Math.min(1, (r.width - 16) / (L ? L.W : r.width))); tx = 8; ty = 8; apply(); save();
  };
  $("zin").onclick = () => { const r = view.getBoundingClientRect(); zoomAt(k * 1.2, r.width / 2, r.height / 2); };
  $("zout").onclick = () => { const r = view.getBoundingClientRect(); zoomAt(k / 1.2, r.width / 2, r.height / 2); };
  const sendFold = () => { save(); vscode.postMessage({ type: "graphFold", fold, all }); };
  $("all").onclick = () => { all = !all; fold = {}; sendFold(); };
  // —— 点击 ——
  cards.addEventListener("click", (ev) => {
    const f = ev.target.closest(".fold");
    if (f) { fold[f.dataset.fold] = false; sendFold(); return; }
    const th = ev.target.closest(".thead");
    if (th) {
      const T = trees.find((x) => x.id === th.dataset.tree);
      if (T) { shut[T.id] = !isShut(T); save(); render(); }
      return;
    }
    const el = ev.target.closest(".card");
    if (!el) return;
    if (el.dataset.k !== "s") { fold[el.dataset.v] = true; sendFold(); return; }
    if (ev.target.closest('[data-act="openReport"]')) { vscode.postMessage({ action: "openReport", sessionId: el.dataset.v }); return; }
    selId = el.dataset.v; highlight();
    vscode.postMessage({ type: "graphOpen", sid: el.dataset.v });
  });
  view.addEventListener("click", (ev) => { if (!ev.target.closest(".card, .thead") && selId) { selId = null; highlight(); } });
  // 宿主每次刷新整份发过来；定位（focus）时连同为了露出它而打开的收起行一起发
  window.addEventListener("message", (ev) => {
    const m = ev.data || {};
    if (m.type !== "graph") return;
    document.body.classList.toggle("scheme-traffic", m.scheme === "trafficLight");
    trees = m.trees || [];
    if (m.fold) { fold = m.fold; all = !!m.all; }
    if (m.focus) {
      const T = trees.find((x) => x.nodes.some((n) => n.id === m.focus));
      if (T) { shut[T.id] = false; focusTree = T.id; selId = m.focus; }
    }
    render();
    if (m.focus && focusTree && L) { ty = -(L.heads[focusTree] - 16) * k; tx = 0; apply(); }
    save();
  });
  apply();
  vscode.postMessage({ type: "graphReady", fold, all });
})();
</script></body></html>`;
}
