/** Host-owned action routing. The webview supplies only an action and row key.
 * Capability/Command/Profile semantics are validated by the Python P1 ports.
 * An adapter callback or installed manifest does not establish capability.
 */
import * as cp from "child_process";
import * as crypto from "crypto";
import { isDeepStrictEqual } from "util";
import type { Capability, Command, ExecutionProfile, SessionRef, CreateTarget, WindowContext, UICommand, UIReceipt } from "./generated/cutletContract";

export const SESSION_OPERATIONS = ["create_interactive", "open_existing", "interrupt", "archive"] as const;
export type SessionOperation = typeof SESSION_OPERATIONS[number];
/** Fixed reasons the host UI maps to localized reader-facing text. */
export const NO_ROUTE_REASON = "The installed adapter has no route for this action.";
export const NO_PROFILE_REASON = "The execution environment has not been established.";
export const NO_JOURNAL_REASON = "Original task/operation journal is not available for this UI action.";
/** A New Session recheck whose displayed original request is no longer pending. */
export class RecheckStaleError extends Error {
  constructor(readonly request: string) {
    super(`No new session was created: request ${request} is no longer pending. Open New Session again to see the current state.`);
  }
}
export interface ActionAvailability { capability: Capability; enabled: boolean; reason: string; receipt?: UIReceipt;
  validated_at?: number; valid_until?: number; }
/** Adapter-owned original application journal. perform must claim a stable scope
 * atomically, persist intent before send and retain unresolved commands across
 * process restart. No task claim or worker authority is implied by this port.
 */
export interface UIAuthority {
  readonly journal_ref: string;
  /** Synchronous read-only original-application eligibility generation. Before exposing
   * any profile/window/target/capability/authorization change, the application
   * atomically advances this nonempty revision and never reuses an old value
   * (including revoke/restore). Missing support cannot authorize creation.
   * This cooperative host contract is not an OS security boundary.
   */
  eligibilityRevision?(): string;
  authorize(command: UICommand): Promise<boolean>;
  recover(scope: string): Promise<UICommand | undefined>;
  perform(scope: string, command: UICommand, send: () => Promise<UIReceipt>): Promise<UIReceipt>;
  reconcile(command: UICommand): Promise<UIReceipt>;
}
export interface ActionAdapter {
  harness: string;
  label: string;
  capabilities(target: SessionRef | undefined, profile: ExecutionProfile): Promise<Capability[]>;
  bindings: Partial<Record<SessionOperation, (command: Command) => Promise<unknown>>>;
  ui?: { authority: UIAuthority; create: (command: UICommand) => Promise<UIReceipt> };
}
export interface SessionActionContext {
  profile: ExecutionProfile;
  window?: WindowContext;
  resolveCreateTarget?(): Promise<CreateTarget | undefined>;
  resolveTarget(id: string): Promise<SessionRef | undefined>;
}
export type SessionActionContextProvider = () => Promise<SessionActionContext | undefined>;
interface Registration extends ActionAdapter { context?: SessionActionContextProvider; generation: object; }
export interface ActionRequest {
  mode: "query" | "prepare";
  command: Command;
  source: Command["source"];
  profile: ExecutionProfile;
  capabilities: Capability[];
  bindings: string[];
}
export interface CapabilityRequest {
  mode: "capability"; harness: string; operation: SessionOperation;
  profile: ExecutionProfile; capabilities: Capability[];
}
export interface UIActionRequest {
  mode: "ui-prepare"; command: UICommand; profile: ExecutionProfile; window: WindowContext;
  capabilities: Capability[]; bindings: string[]; authorized: boolean;
}
export interface UIReceiptRequest { mode: "ui-receipt"; command: UICommand; receipt: UIReceipt; }
export type ActionBridge = (request: ActionRequest | CapabilityRequest | UIActionRequest | UIReceiptRequest) => Promise<ActionAvailability>;

export function pythonActionBridge(script: string): ActionBridge {
  return (request) => new Promise((resolve, reject) => {
    const child = cp.execFile("python3", [script], { timeout: 10000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      try {
        if (!stdout.trim()) throw new Error(`Session action validation failed: ${String(err || stderr || "empty response")}`);
        const result = JSON.parse(stdout);
        if (err || result.ok !== true) throw new Error(result.error || String(err));
        resolve(result as ActionAvailability);
      } catch (e) { reject(e); }
    });
    child.stdin?.end(JSON.stringify(request));
  });
}

export class SessionActions {
  private adapters = new Map<string, Registration>();
  private inflight = new Set<string>();
  private uncertain = new Set<string>();
  private journalScopes = new Map<string, string>();
  constructor(private bridge: ActionBridge) {}
  register(adapter: ActionAdapter, provider?: SessionActionContextProvider): { dispose(): void } {
    if (this.adapters.has(adapter.harness)) throw new Error(`Duplicate session adapter: ${adapter.harness}`);
    const registered: Registration = { ...adapter, bindings: Object.freeze({ ...adapter.bindings }),
      ui: adapter.ui && Object.freeze({ ...adapter.ui }), context: provider, generation: {} };
    this.adapters.set(adapter.harness, registered);
    return { dispose: () => { if (this.adapters.get(adapter.harness) === registered) this.adapters.delete(adapter.harness); } };
  }
  token(harness: string): unknown { return this.adapters.get(harness)?.generation; }
  setContext(harness: string, provider: SessionActionContextProvider): void {
    const adapter = this.adapters.get(harness);
    if (!adapter) throw new Error("No registered session adapter for this context.");
    // Context updates are registrations too: pending preparations must not use
    // a profile resolved against an earlier provider.
    adapter.context = provider;
    adapter.generation = {};
  }
  async context(harness: string): Promise<SessionActionContext | undefined> {
    const adapter = this.adapters.get(harness), provider = adapter?.context, generation = this.token(harness);
    const context = await provider?.();
    if (this.adapters.get(harness) !== adapter || this.token(harness) !== generation) {
      throw new Error("Session adapter registration changed; query again.");
    }
    return context;
  }
  hasUICreators(): boolean { return [...this.adapters.values()].some((adapter) => !!adapter.ui); }
  /** Whether the registered adapter declares a route for the operation at all.
   * Without one the operation is unsupported for every profile and target.
   */
  routes(operation: SessionOperation, harness: string): boolean {
    const adapter = this.adapters.get(harness);
    return !!adapter?.bindings[operation] || (operation === "create_interactive" && !!adapter?.ui);
  }
  list(): Array<{ harness: string; label: string }> {
    return [...this.adapters.values()].map(({ harness, label }) => ({ harness, label }));
  }
  private key(operation: SessionOperation, target: SessionRef): string {
    return JSON.stringify([operation, target.harness, target.id, target.env]);
  }
  private async request(mode: "query" | "prepare", operation: SessionOperation, target: SessionRef,
                        profile: ExecutionProfile, source: Command["source"],
                        adapter = this.adapters.get(target.harness), payload: Command["payload"] = {}): Promise<ActionRequest> {
    target = structuredClone(target); profile = structuredClone(profile); source = structuredClone(source);
    payload = structuredClone(payload);
    const now = Date.now() / 1000, id = crypto.randomUUID();
    return { mode, source, profile, bindings: Object.keys(adapter?.bindings || {}),
      capabilities: adapter ? await adapter.capabilities(structuredClone(target), structuredClone(profile)) : [],
      command: { schema_version: 1, id, operation, target, source, authorization_ref: source.ref,
        task_ref: null, idempotency_key: id, correlation_id: id, created_at: now, payload } };
  }
  async unbound(operation: SessionOperation, harness: string, profile?: ExecutionProfile): Promise<{ status: string; reason: string }> {
    const adapter = this.adapters.get(harness);
    if (!adapter || !this.routes(operation, harness)) return { status: "unsupported", reason: NO_ROUTE_REASON };
    if (!profile) return { status: "unknown", reason: NO_PROFILE_REASON };
    // No fabricated SessionRef: capability lookup accepts a scope, creation
    // still needs a native creator/target and original operation authority.
    const capabilities = await adapter.capabilities(undefined, profile);
    const result = await this.bridge({ mode: "capability", harness, operation, profile, capabilities });
    return { status: result.capability.status, reason: result.reason };
  }
  async creationAvailability(harness: string): Promise<{ enabled: boolean; status: string; reason: string; request?: string }> {
    const adapter = this.adapters.get(harness), token = this.token(harness), context = await this.context(harness);
    const authority = adapter?.ui?.authority;
    // Recovery is read-only and remains reachable when new creation eligibility
    // has been revoked. A selected reconcile entry carries its original key to
    // reconcileCreation; it never grants a fresh create if the pending disappears.
    if (authority?.journal_ref && context?.window && context.resolveCreateTarget) {
      const target = await context.resolveCreateTarget();
      if (target?.harness === harness && target.env === context.profile.location
          && target.window_id === context.window.window_id && target.workspace === context.window.workspace) {
        const scope = JSON.stringify(["create_interactive", harness, target.env, target.workspace, target.window_id]);
        const originalJournal = this.journalScopes.get(scope);
        if (originalJournal && originalJournal !== authority.journal_ref) throw new Error("Original UI journal changed; reconcile it before acting.");
        const pending = await authority.recover(scope);
        if (this.adapters.get(harness) !== adapter || this.token(harness) !== token) throw new Error("Session adapter registration changed; query again.");
        if (pending) return { enabled: true, status: "reconcile", request: pending.idempotency_key,
          reason: `Recheck original request ${pending.idempotency_key}; no new creation.` };
      }
    }
    const base = await this.unbound("create_interactive", harness, context?.profile);
    if (base.status !== "supported") return { ...base, enabled: false };
    if (!adapter?.ui?.authority || !context?.window || !context.resolveCreateTarget) {
      return { enabled: false, status: "unknown", reason: "The original application journal and creation context are not connected." };
    }
    try {
      const revision = adapter.ui.authority.eligibilityRevision?.();
      if (typeof revision !== "string" || !revision.trim()) throw new Error("Original application eligibility revision is unavailable.");
    } catch (error) {
      return { enabled: false, status: "unknown", reason: String(error) };
    }
    return { enabled: true, status: "supported", reason: "" };
  }
  /** Resolve and claim the original creation scope shared by a new create and
   * its read-only recheck. The caller must release the returned scope.
   */
  private async creationScope(harness: string) {
    const adapter = this.adapters.get(harness), token = this.token(harness);
    const context = await this.context(harness), authority = adapter?.ui?.authority;
    if (!adapter?.ui || !authority?.journal_ref || !context?.window || !context.resolveCreateTarget) {
      throw new Error("The original application journal and creation context are not connected.");
    }
    const revisionReader = authority.eligibilityRevision;
    const target = structuredClone(await context.resolveCreateTarget());
    if (!target || target.harness !== harness || target.env !== context.profile.location
        || target.window_id !== context.window.window_id || target.workspace !== context.window.workspace) {
      throw new Error("The native creation target does not match its window.");
    }
    const window = structuredClone(context.window), profile = structuredClone(context.profile);
    const scope = JSON.stringify(["create_interactive", harness, target.env, target.workspace, target.window_id]);
    const check = () => {
      if (this.adapters.get(harness) !== adapter || this.token(harness) !== token) {
        throw new Error("Session adapter registration changed; query again.");
      }
    };
    check();
    const originalJournal = this.journalScopes.get(scope);
    if (originalJournal && originalJournal !== authority.journal_ref) throw new Error("Original UI journal changed; reconcile it before acting.");
    this.journalScopes.set(scope, authority.journal_ref);
    if (this.inflight.has(scope)) throw new Error("Action is already in progress.");
    this.inflight.add(scope);
    return { adapter, authority, revisionReader, target, window, profile, scope, check };
  }
  private async reconcileOriginal(scope: string, authority: UIAuthority, pending: UICommand): Promise<UIReceipt> {
    if (JSON.stringify([pending.operation, pending.target.harness, pending.target.env,
      pending.window.workspace, pending.window.window_id]) !== scope) throw new Error("Recovered UI scope mismatch.");
    const reconciled = await authority.reconcile(structuredClone(pending));
    const result = await this.bridge({ mode: "ui-receipt", command: pending, receipt: reconciled });
    if (!result.receipt || result.receipt.status === "unknown") {
      throw new Error(`The previous result is unknown; reconcile original request ${pending.idempotency_key} before retrying.`);
    }
    return result.receipt;
  }
  /** The New Session reconcile entry. It rechecks only the original request the
   * menu displayed and never creates; a request resolved or replaced since then
   * makes the selection stale, and the user queries the menu again.
   */
  async reconcileCreation(harness: string, request: string): Promise<UIReceipt> {
    if (typeof request !== "string" || !request.trim()) throw new Error("A recheck requires the original request key.");
    const { authority, scope, check } = await this.creationScope(harness);
    try {
      const pending = await authority.recover(scope);
      check();
      if (!pending || pending.idempotency_key !== request) throw new RecheckStaleError(request);
      return await this.reconcileOriginal(scope, authority, pending);
    } finally { this.inflight.delete(scope); }
  }
  /** A real click starts a new create only after recovery of the original scope.
   * UI adapters, unlike managed commands, never borrow a running worker claim.
   */
  async create(harness: string, source: Command["source"], payload: Command["payload"] = {}): Promise<UIReceipt> {
    const { adapter, authority, revisionReader, target, window, profile, scope, check } = await this.creationScope(harness);
    const revision = () => {
      const value = revisionReader?.call(authority);
      if (typeof value !== "string" || !value.trim()) throw new Error("Original application eligibility revision is unavailable.");
      return value;
    };
    try {
      const pending = await authority.recover(scope);
      check();
      // Never silently turn a recovered request into a fresh click/new key.
      if (pending) return await this.reconcileOriginal(scope, authority, pending);
      revision();
      const id = crypto.randomUUID();
      const command: UICommand = { schema_version: 1, id, operation: "create_interactive", source: structuredClone(source),
        authorization_ref: source.ref, target, window, idempotency_key: id, correlation_id: id,
        created_at: Date.now() / 1000, payload: structuredClone(payload) };
      // Authorizers cannot rewrite the immutable command subsequently executed.
      const authorized = await authority.authorize(structuredClone(command));
      const prepared = await this.bridge({ mode: "ui-prepare", command: structuredClone(command), profile, window,
        capabilities: await adapter.capabilities(undefined, structuredClone(profile)),
        bindings: ["create_interactive"], authorized });
      if (!prepared.enabled) throw new Error(prepared.reason);
      check();
      const receipt = await authority.perform(scope, structuredClone(command), async () => {
        check();
        // Capture before the first await in the journal's newly claimed send.
        // The original application invalidates this revision on eligibility
        // changes, including capability/authorization revocation and ABA.
        const eligibility = revision();
        const current = await this.context(harness);
        check();
        if (!current?.window || current.window.window_id !== window.window_id
            || current.window.workspace !== window.workspace || current.profile.location !== profile.location) {
          throw new Error("UI window context changed; reconcile the original request.");
        }
        // Snapshot before capability/authorization callbacks can suspend or
        // mutate provider-owned objects. Validate this exact value snapshot.
        const validated = structuredClone({ profile: current.profile, window: current.window });
        const capabilities = structuredClone(await adapter.capabilities(undefined, structuredClone(validated.profile)));
        const authorized = await authority.authorize(structuredClone(command));
        const ready = await this.bridge({ mode: "ui-prepare", command: structuredClone(command),
          ...structuredClone(validated), capabilities, bindings: ["create_interactive"], authorized });
        if (!ready.enabled) throw new Error(ready.reason);
        check();
        const nativeTarget = structuredClone(await current.resolveCreateTarget?.());
        const atSend = await this.context(harness);
        check();
        if (!atSend || !isDeepStrictEqual({ profile: atSend.profile, window: atSend.window }, validated)
            || !isDeepStrictEqual(nativeTarget, target)) {
          throw new Error("UI window context changed; reconcile the original request.");
        }
        // Revisions cover original application authority and capability changes
        // which do not alter the value snapshot. No await after this final gate.
        if (revision() !== eligibility) throw new Error("Creation eligibility changed; reconcile the original request.");
        check();
        const now = Date.now() / 1000;
        if (typeof ready.validated_at !== "number" || !Number.isFinite(ready.validated_at)
            || typeof ready.valid_until !== "number" || !Number.isFinite(ready.valid_until)
            || now < Math.floor(ready.validated_at * 1000) / 1000 || now > ready.valid_until) {
          throw new Error("Creation validation proof missing or expired; reconcile the original request.");
        }
        const raw = await adapter.ui!.create(structuredClone(command));
        // Validate before the journal is allowed to record a confirmed result.
        const checked = await this.bridge({ mode: "ui-receipt", command, receipt: raw });
        if (!checked.receipt) throw new Error("Native creation receipt missing; reconcile the original request.");
        return checked.receipt;
      });
      const result = await this.bridge({ mode: "ui-receipt", command, receipt });
      if (!result.receipt || result.receipt.status === "unknown") throw new Error(`Creation result unknown; reconcile original request ${id}.`);
      return result.receipt;
    } finally { this.inflight.delete(scope); }
  }
  async describe(operation: SessionOperation, target: SessionRef, profile: ExecutionProfile,
                 source: Command["source"], payload: Command["payload"] = {}): Promise<ActionAvailability> {
    const request = await this.request("query", operation, target, profile, source, undefined, payload);
    const result = await this.bridge(request);
    const key = this.key(operation, target);
    if (result.enabled && operation !== "open_existing") return { ...result, enabled: false, reason: NO_JOURNAL_REASON };
    if (this.inflight.has(key) || this.uncertain.has(key)) {
      return { ...result, enabled: false, reason: this.uncertain.has(key)
        ? "The previous result is unknown; reconcile it before retrying." : "The action is already in progress." };
    }
    return result;
  }
  async invoke(operation: SessionOperation, target: SessionRef, profile: ExecutionProfile,
               source: Command["source"], ...captured: [unknown?, Command["payload"]?]): Promise<unknown> {
    // Omitted means capture now; explicitly supplied undefined means that the
    // caller already observed no registration. Never recapture that snapshot.
    const expectedAdapter = captured.length ? captured[0] : this.token(target.harness);
    if (this.token(target.harness) !== expectedAdapter) throw new Error("Session adapter registration changed; query again.");
    const key = this.key(operation, target);
    const adapter = this.adapters.get(target.harness), binding = adapter?.bindings[operation];
    if (this.inflight.has(key) || this.uncertain.has(key)) throw new Error("Action in progress or result unknown; do not replay.");
    this.inflight.add(key);
    let sent = false;
    try {
      const request = await this.request("prepare", operation, target, profile, source, adapter, captured[1]);
      const result = await this.bridge(request);
      if (!result.enabled) throw new Error(result.reason);
      if (operation !== "open_existing") throw new Error(NO_JOURNAL_REASON);
      if (this.adapters.get(request.command.target.harness) !== adapter || this.token(target.harness) !== expectedAdapter) {
        throw new Error("Session adapter registration changed; query again.");
      }
      if (!binding) throw new Error("No native binding for this action.");
      sent = true;
      return await binding(request.command);
    } catch (e) {
      // Reversible reads can be retried deliberately. Write outcomes cannot be
      // replayed on a timeout/error; a failed command call is not proof of no effect.
      if (sent && operation !== "open_existing") this.uncertain.add(key);
      throw e;
    } finally { this.inflight.delete(key); }
  }
}

/** Declarations describe the adapter's actual route. Real UI receipts are still
 * missing for the built-in routes, so these registrations never grant support.
 * Scope/version evidence must be supplied by a native provider before enabling.
 */
export function candidateCapabilities(harness: string, profile: ExecutionProfile, version: string | null,
                                      unsupported: ReadonlySet<string>): Capability[] {
  return SESSION_OPERATIONS.map((operation) => ({
    operation, harness, runtime: profile.runtime, scope: profile.location,
    status: unsupported.has(operation) ? "unsupported" : "unknown",
    reason: unsupported.has(operation) ? NO_ROUTE_REASON
      : version ? "The native UI result has not been verified for this host and version."
        : "The native extension is not installed in this host.",
    adapter: harness, adapter_version: version, package_version: version,
    verified_at: null, evidence: [], conditions: [],
    ...(operation === "open_existing" ? { read_only: true } : {}),
  }));
}
