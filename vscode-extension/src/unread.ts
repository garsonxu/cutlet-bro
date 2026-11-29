// 认tab与未读标记：标签截断与比对、按标签推断哪个会话开着、未读标记的存储与追踪。
// 规则见 docs/CLEAN-ROOM.md 第一项；本文件的导出名与签名按那一节的「接口」写。

export const DEFAULT_TAB_LABEL = "Claude Code";

export interface TabInfo {
  label: string;
  visible: boolean;
  focused: boolean;
}

export interface BindSession {
  sid: string;
  titles: string[];
  hosted: boolean;
  elsewhere: boolean;
  inPool: boolean;
}

export interface Binding {
  label: string;
  k: number;
  visible?: boolean;
  focused?: boolean;
}

export interface Memento {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

export const UNREAD_KEY = "cutletBro.unreadSessions";

export const UNREAD_CAP = 500;

export interface Observation {
  sid: string;
  busy: boolean;
  hosted: boolean;
  handler?: "human" | "agent";
}

// 本文件刻意不写任何会话状态名：契约闸（源仓的test_contract_gate.py，测试不随扩展发布）
// 只扫extension.ts，「忙不忙」「是不是本窗口起的」「在不在别处活着」都由调用方算好传进来，
// 这里只认布尔值。

// ── 标签：截断与比对 ────────────────────────────────────────────────────────

/** tab标签最多显示的UTF-16码元数；超过就截成前LABEL_KEEP个码元加省略号。 */
const LABEL_MAX = 25;
const LABEL_KEEP = 24;
const ELLIPSIS = "…";

/** 会话标题在tab上显示成什么。按UTF-16码元截，代理对被切开也不管，与tab实际显示一致。 */
export function labelOf(title: string | undefined | null): string {
  if (!title) return DEFAULT_TAB_LABEL;
  return title.length > LABEL_MAX ? title.slice(0, LABEL_KEEP) + ELLIPSIS : title;
}

/** 连续空白换成一个半角空格再去首尾空白：tab标签里的换行、制表符与标题里的写法对得上。 */
function squashSpace(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/**
 * tab标签是不是这个标题。带省略号的标签按前缀比，标题必须比前缀长：
 * 正好等于前缀的标题不会被截断，显示出来不带省略号，所以不是它。
 */
export function labelMatches(label: string, title: string): boolean {
  const l = squashSpace(label);
  const t = squashSpace(title);
  if (!l || !t) return false;
  if (l.endsWith(ELLIPSIS)) {
    const p = l.slice(0, -ELLIPSIS.length);
    return p !== "" && t !== p && t.startsWith(p);
  }
  return l === t;
}

// ── 认tab：宿主会话先认，再在候选池里推断 ───────────────────────────────────

function matchesLabel(s: BindSession, label: string): boolean {
  return s.titles.some((x) => labelMatches(label, x));
}

/**
 * 按标签认出本窗口的tab各属于哪个会话，键是会话ID。
 *
 * 同标签的tab归一组，组按标签第一次出现的顺序处理；默认标签整组跳过，无标题会话都叫这个。
 * 只有候选数正好等于这一组的tab数、且没有同名对手时才认领：撞名时不挑，
 * 宁可这一组谁也不认，也不把未读挂到你正看着的会话上。在别处活着的会话完全不参与。
 */
export function bindTabs(tabs: TabInfo[], sessions: BindSession[]): Map<string, Binding> {
  const groups = new Map<string, TabInfo[]>();
  for (const t of tabs) {
    if (t.label === DEFAULT_TAB_LABEL) continue;
    const g = groups.get(t.label);
    if (g) g.push(t);
    else groups.set(t.label, [t]);
  }

  const out = new Map<string, Binding>();
  const claimed = new Set<string>();
  const local = sessions.filter((s) => !s.elsewhere);

  // 一组只有一个tab时前台状态取那个tab的；多个tab时认得出开在本窗口，但不知道哪个在前台。
  const claim = (label: string, group: TabInfo[], winners: BindSession[]): void => {
    const k = group.length;
    const one = k === 1 ? group[0] : undefined;
    for (const s of winners) {
      claimed.add(s.sid);
      out.set(s.sid, { label, k, visible: one?.visible, focused: one?.focused });
    }
  };

  // 第一步：本窗口宿主起的会话先认。宿主会话可能开在侧边栏的聊天视图里、没有tab，
  // 而同名tab其实属于别的会话（重载后还没启动的那种），所以有非宿主的同名会话就不认。
  const pending: Array<[string, TabInfo[]]> = [];
  for (const [label, group] of groups) {
    const hits = local.filter((s) => matchesLabel(s, label));
    const cands = hits.filter((s) => s.hosted && !claimed.has(s.sid));
    const rival = hits.some((s) => !s.hosted);
    if (cands.length === group.length && !rival) claim(label, group, cands);
    else pending.push([label, group]);
  }

  // 第二步：在候选池（宿主起的、属于本工作区或经深链打开过的）里推断。
  // 池外有同名会话时放弃：它可能正是这个tab真正的主人。
  for (const [label, group] of pending) {
    const hits = local.filter((s) => !claimed.has(s.sid) && matchesLabel(s, label));
    const cands = hits.filter((s) => s.hosted || s.inPool);
    const rival = hits.some((s) => !s.hosted && !s.inPool);
    if (cands.length === group.length && !rival) claim(label, group, cands);
  }
  return out;
}

// ── 未读存储 ─────────────────────────────────────────────────────────────────

/**
 * 全局一份未读会话ID列表，按插入顺序排，最多UNREAD_CAP条。
 * 不按工作区分：看板跨项目，别的窗口标的这边也要看得见，所以每次写之前都先重读。
 */
export class UnreadStore {
  private list: string[] = [];
  private set_ = new Set<string>();

  constructor(private readonly m: Memento) {
    this.refresh();
  }

  /** 从存储重读。只留非空字符串、去重保留首次位置、取最后UNREAD_CAP条；返回内容有没有变。 */
  refresh(): boolean {
    const raw = this.m.get<unknown>(UNREAD_KEY);
    const seen = new Set<string>();
    const next: string[] = [];
    if (Array.isArray(raw)) {
      for (const v of raw) {
        if (typeof v !== "string" || v === "" || seen.has(v)) continue;
        seen.add(v);
        next.push(v);
      }
    }
    const kept = next.length > UNREAD_CAP ? next.slice(next.length - UNREAD_CAP) : next;
    const changed = kept.length !== this.list.length || kept.some((v, i) => v !== this.list[i]);
    this.list = kept;
    this.set_ = new Set(kept);
    return changed;
  }

  /** 只查内存里的列表，不重读。 */
  has(sid: string): boolean {
    return this.set_.has(sid);
  }

  /** 重读后给一份副本，调用方改它不影响存储。 */
  ids(): string[] {
    this.refresh();
    return this.list.slice();
  }

  /**
   * 标未读或已读，返回有没有写。已经是要的状态就不写。
   * 标未读时满了从最早插入的删起；重复标记不挪位置。写入不等待，失败就吞掉，下次再写。
   */
  set(sid: string, unread: boolean): boolean {
    this.refresh();
    if (this.has(sid) === unread) return false;
    if (unread) {
      while (this.list.length >= UNREAD_CAP) {
        const gone = this.list.shift();
        if (gone !== undefined) this.set_.delete(gone);
      }
      this.list.push(sid);
      this.set_.add(sid);
    } else {
      this.list = this.list.filter((x) => x !== sid);
      this.set_.delete(sid);
    }
    Promise.resolve(this.m.update(UNREAD_KEY, this.list.slice())).then(undefined, () => undefined);
    return true;
  }
}

// ── 未读追踪：标记与清除 ─────────────────────────────────────────────────────

/**
 * 每帧看板喂进来，判断哪个会话「在后台跑完了、你还没看」。
 *
 * 本次运行由追踪器标的未读，tab一变可见就清；别处来的标记（重载前标的、别的窗口标的）
 * 只在tab从非焦点变成焦点时清。初始视为非焦点，所以启动时前台那个tab的未读会清；
 * 焦点一直在它身上时不重复清，你看着它时手动标的未读才留得住。
 */
export class UnreadTracker {
  /** 上一帧每个会话忙不忙、什么时刻观察到的。 */
  private prev = new Map<string, { busy: boolean; at: number }>();
  /** 本次运行由追踪器标的未读。 */
  private markedHere = new Set<string>();
  /** 每个会话上一次是不是焦点。 */
  private wasFocused = new Map<string, boolean>();

  constructor(readonly store: UnreadStore, private readonly gapMs: number) {}

  isUnread(sid: string): boolean {
    return this.store.has(sid);
  }

  /**
   * 喂一帧完整看板，返回有没有改动。刚从忙变成不忙、而你看不到它时标未读：
   * 只看由人接手的会话：本窗口起、认得出唯一的tab且tab不可见。缺接手者字段按人处理。
   * 两次观察隔得超过gapMs就不拿旧值判转变，中间发生了什么不知道。
   */
  observe(obs: Observation[], bindings: Map<string, Binding>, now: number): boolean {
    let changed = this.store.refresh();
    const next = new Map<string, { busy: boolean; at: number }>();
    for (const o of obs) {
      if (o.handler === "agent") continue;
      const p = this.prev.get(o.sid);
      const b = bindings.get(o.sid);
      const finished = p !== undefined && now - p.at <= this.gapMs && p.busy && !o.busy;
      const unseen =
        o.hosted && b !== undefined && b.k === 1 && b.visible === false;
      if (finished && unseen) {
        if (this.store.set(o.sid, true)) changed = true;
        this.markedHere.add(o.sid);
      }
      next.set(o.sid, { busy: o.busy, at: now });
    }
    this.prev = next;
    const cleared = this.applyClears(bindings);
    return cleared || changed;
  }

  /** 按tab的前台状态清未读，返回有没有改动。同标签多个tab的会话前台未知，不拿来清。 */
  applyClears(bindings: Map<string, Binding>): boolean {
    let changed = false;
    const seen = new Set<string>();
    for (const [sid, b] of bindings) {
      if (b.k !== 1) continue;
      seen.add(sid);
      if (b.visible && this.markedHere.has(sid)) {
        this.markedHere.delete(sid);
        if (this.store.set(sid, false)) changed = true;
      }
      const was = this.wasFocused.get(sid) === true;
      if (b.focused && !was) {
        if (this.store.set(sid, false)) changed = true;
      }
      this.wasFocused.set(sid, Boolean(b.focused));
    }
    for (const sid of Array.from(this.wasFocused.keys())) {
      if (!seen.has(sid)) this.wasFocused.delete(sid);
    }
    return changed;
  }

  /** 清空上一帧。退出搜索时调：搜索期间没取数，搜索前那一帧不能拿来判转变。 */
  reseed(): void {
    this.prev.clear();
  }

  /** 右键手动标。手动标的未读不进「本次运行标的」集合，tab可见也不清。 */
  mark(sid: string, unread: boolean): boolean {
    if (!unread) this.markedHere.delete(sid);
    return this.store.set(sid, unread);
  }
}
