// 车道图的画线：宿主把树的结构和车道号写在行上（data-l* 属性、--lane），
// webview 量出每个节点（圆点，或收起行、plan行的 .ln）的中心，交给这里算 SVG 路径。
//
// **这个函数会被原样塞进 webview 脚本**（extension.ts 用 lanePaths.toString() 注入），写法同 rowFilter.ts：
// 自给自足，不引用本文件以外的名字，函数体里不写模板字符串和反引号。放在独立模块是为了能像普通模块一样测
// （lane-draw.test.ts）。路径的画法照原型 lane4.js 的 draw()：最新在上，父节点在子节点下面。

export interface LaneNode {
  id: string;
  /** 父节点 id（data-lp），树根为空 */
  p: string;
  /** 进来的边：relay 接力 / branch 分支 / takeover 接手 / band plan行到展开出来的线头（由括线画）/ membership 总台树中的属于 */
  e: string;
  /** 节点种类（data-lk）：s 会话、run / lines / line 收起的那一行、proj plan方块、group 事务组、root 总台锚点 */
  k: string;
  lane: number;
  /** 这个节点派出的线共用的总线在第几道，没有为 -1 */
  bus: number;
  /** 只有一个会话的线，直接画在派出者的总线上 */
  onBus: boolean;
  /** plan行展开时括线在第几道，没有为 -1 */
  bk: number;
  /** 和父之间隔着收进「已了结」那一行的会话：边画成点线 */
  via?: boolean;
  x: number;
  y: number;
}
export interface LanePath { cls: string; a: string; z: string; d: string }

/** 一块（data-lb 相同的行）露出来的节点 → 边的路径。rh 是行高，lw 是车道间距。
 *  父节点不在（被筛掉、或组收起了）的边不画。 */
export function lanePaths(nodes: LaneNode[], rh: number, lw: number): LanePath[] {
  const out: LanePath[] = [];
  if (!nodes.length) return out;
  const byId: Record<string, LaneNode> = {};
  for (const n of nodes) byId[n.id] = n;
  const base = nodes[0].x - nodes[0].lane * lw;
  const X = (l: number) => base + l * lw;
  // 括线：plan行 → 往右下拐到括线那一道 → 一路下到最底下那条线的线头，每个线头伸一个小钩过去
  for (const pv of nodes) {
    if (pv.bk < 0) continue;
    const rs = nodes.filter((v) => v.p === pv.id && v.e === "band").sort((a, b) => a.y - b.y);
    if (!rs.length) continue;
    const xs = X(pv.lane), ys = pv.y, xb = X(pv.bk);
    const hook = (v: LaneNode) => "Q" + xb + "," + v.y + " " + (xb + 5) + "," + v.y + " H" + X(v.lane);
    const low = rs[rs.length - 1];
    out.push({ cls: "e branch bracket", a: pv.id, z: low.id,
      d: "M" + xs + "," + (ys + 4.5) + " C" + xs + "," + (ys + rh * 0.5) + " " + xb + "," + (ys + rh * 0.3) + " " + xb + ","
        + (ys + rh * 0.7) + " V" + (low.y - 5) + " " + hook(low) });
    for (const v of rs.slice(0, -1)) {
      out.push({ cls: "e branch bracket", a: pv.id, z: v.id, d: "M" + xb + "," + (v.y - 5) + " " + hook(v) });
    }
  }
  for (const v of nodes) {
    const p = v.p ? byId[v.p] : undefined;
    if (!p || v.e === "band") continue;
    const xv = X(v.lane), yv = v.y, xp = X(p.lane), yp = p.y;
    let d: string;
    if (v.e === "membership") {
      // 总台树父在上面，沿父车道向下再拐到成员，旧边型保持原义。
      const dy = Math.min(6, Math.abs(yv - yp) / 2);
      const dir = yv >= yp ? 1 : -1;
      d = xv === xp ? "M" + xp + "," + yp + " V" + yv
        : "M" + xp + "," + yp + " V" + (yv - dir * dy) + " Q" + xp + "," + yv + " " + (xp + Math.sign(xv - xp) * dy) + "," + yv + " H" + xv;
    } else if (v.e === "branch" && p.bus >= 0) {
      // 分支：从父节点弯上去接到总线，沿总线上到这一行；不在总线上的线头再拐过去
      const xs = X(p.bus), yb = yp - rh;
      d = "M" + xp + "," + yp + " C" + xp + "," + (yp - rh * 0.5) + " " + xs + "," + (yp - rh * 0.5) + " " + xs + "," + yb;
      if (v.onBus || v.lane === p.bus) d += " V" + yv;
      else {
        const sg = xv > xs ? 1 : -1;
        d += yb - 6 > yv ? " V" + (yv + 6) + " Q" + xs + "," + yv + " " + (xs + sg * 6) + "," + yv + " H" + xv : " H" + xv;
      }
    } else if (v.lane === p.lane) d = "M" + xv + "," + yv + " V" + yp;
    else if (yp - rh > yv) {
      d = "M" + xv + "," + yv + " V" + (yp - rh) + " C" + xv + "," + (yp - rh * 0.45) + " " + xp + "," + (yp - rh * 0.55) + " " + xp + "," + yp;
    } else d = "M" + xv + "," + yv + " C" + xv + "," + (yv + yp) / 2 + " " + xp + "," + (yv + yp) / 2 + " " + xp + "," + yp;
    // 连着收起行的边画点线；接手边照旧画虚线（整条线收起行进出都是接手边，0.16.0）
    const fold = (k: string) => k === "run" || k === "lines" || k === "line" || k === "rest";
    const pill = v.e !== "takeover" && (fold(v.k) || fold(p.k) || v.via) ? " pill" : "";
    out.push({ cls: "e " + (v.e || "relay") + pill, a: p.id, z: v.id, d });
  }
  return out;
}
