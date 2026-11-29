// 只读Chromium DevTools Protocol（CDP）：VS Code测试模式把globalState放在内存，
// 直接读取真实窗口的通知中心，避免把配置库缺失误报成没有Python提示。
export interface WarningObservation { visible: boolean | null; messages: string[]; error?: string }

async function messages(port: string): Promise<string[]> {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
  const targets = await response.json() as Array<{ type: string; url: string; webSocketDebuggerUrl: string }>;
  const target = targets.find((t) => t.type === "page" && t.url.includes("workbench"));
  if (!target) throw new Error("CDP没有VS Code工作台窗口");
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  try {
    return await new Promise<string[]>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("CDP读取通知超时")), 2000);
      const fail = (error: Error) => { clearTimeout(timeout); reject(error); };
      socket.addEventListener("error", () => fail(new Error("CDP连接失败")), { once: true });
      socket.addEventListener("open", () => socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: {
        expression: `Array.from(document.querySelectorAll('.notifications-list-container .notification-list-item-message, .notification-toast .notification-list-item-message'))
          .filter(el => el.getClientRects().length > 0).map(el => el.textContent || '')`,
        returnByValue: true,
      } })), { once: true });
      socket.addEventListener("message", (event) => {
        try {
          const message = JSON.parse(String(event.data));
          if (message.id !== 1) return;
          const value: unknown = message.result?.result?.value;
          if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
            fail(new Error("CDP通知结果不可识别"));
          } else { clearTimeout(timeout); resolve(value); }
        } catch (error) { fail(new Error(String(error))); }
      });
    });
  } finally { socket.close(); }
}

export async function observePythonWarning(port: string): Promise<WarningObservation> {
  let observed: string[] | null = null, error = "";
  const deadline = Date.now() + 5000;
  do {
    try {
      observed = await messages(port);
      if (observed.some((m) => /python/i.test(m))) return { visible: true, messages: observed };
    } catch (cause) { error = String(cause); }
    await new Promise((resolve) => setTimeout(resolve, 250));
  } while (Date.now() < deadline);
  return observed === null ? { visible: null, messages: [], error }
    : { visible: false, messages: observed };
}
