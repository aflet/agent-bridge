import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { vscodeProcess, watchVSCodeCard } from './vscode-cards.mjs';

const conversationPath = /^\/c\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/?$/i;

export function conversationTarget(target, port) {
  // Antigravity desktop serves conversation pages on both HTTP and HTTPS.
  // Match the literal loopback address and an explicit local port in either case.
  if (target?.type !== 'page' || !/^[a-f0-9]{32}$/i.test(target.id) ||
      !/^https?:\/\/127\.0\.0\.1:\d{1,5}\//.test(target.url)) return;
  if (!URL.canParse(target.url)) return;
  const url = new URL(target.url);
  const address = 'ws://127.0.0.1:' + port + '/devtools/page/' + target.id;
  if (conversationPath.test(url.pathname) && address === target.webSocketDebuggerUrl) {
    return { pathname: url.pathname, address };
  }
}

function connect(address) {
  const socket = new WebSocket(address);
  let sequence = 0;
  const pending = new Map();
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error('本地连接超时。'));
    }, 2000);
    socket.addEventListener('open', () => { clearTimeout(timeout); resolve(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timeout); reject(new Error('本地连接中断。')); }, { once: true });
    socket.addEventListener('close', () => { clearTimeout(timeout); reject(new Error('本地连接关闭。')); }, { once: true });
  });
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    const settle = pending.get(message.id);
    if (settle) settle(message);
  });
  return {
    close: () => socket.close(),
    async call(method, params = {}) {
      await ready;
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        const timeout = setTimeout(() => {
          pending.delete(id);
          reject(new Error('未收到会话页面响应。'));
        }, 2000);
        pending.set(id, ({ result, error }) => {
          clearTimeout(timeout);
          pending.delete(id);
          if (error) reject(new Error(error.message));
          else resolve(result);
        });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
  };
}

// Antigravity unmounts inline MCP apps when their "Worked for" section closes.
// Identify the registered handoff in the host's group data and use its own
// toggle. The original iframe continues to own the UI and stop action.
export function keepInlineCardsOpen(pathname) {
  const state = globalThis.opencodeInlineCards;
  if (location.pathname !== pathname) return;
  if (state?.pathname === pathname) {
    state.refresh();
    return;
  }
  state?.dispose();

  const view = '[data-testid="conversation-view"]';
  const toggle = '[data-testid="worked-for-collapsible"]';
  const selector = view + ' ' + toggle;
  const obsoleteCard = '[data-opencode-conversation-status]';
  const manual = new Set();
  const attempts = new WeakMap();
  let timer;

  function isHandoff(call) {
    if (/^mcp_opencode[-_]executor_runner_opencode_(?:execute_plan|delegate|session_config)$/.test(call?.name ?? '')) return true;
    if (call?.name !== 'call_mcp_tool') return false;
    try {
      const args = JSON.parse(call.argumentsJson);
      return /^opencode[-_]executor_runner$/.test(args.ServerName ?? '') &&
        ['opencode_execute_plan', 'opencode_delegate', 'opencode_session_config'].includes(args.ToolName);
    } catch { return false; }
  }

  function handoffKeys(button) {
    // The collapsed DOM contains only the toggle. The host segment identifies
    // the tools in the group, including the alternate fiber during updates.
    const fiberKey = Object.keys(button).find((key) => key.startsWith('__reactFiber$'));
    for (let node = button[fiberKey], depth = 0; node && depth < 12; node = node.return, depth++) {
      const current = node.memoizedProps?.segment?.steps;
      const alternate = node.alternate?.memoizedProps?.segment?.steps;
      if (!Array.isArray(current) && !Array.isArray(alternate)) continue;
      const steps = [...(Array.isArray(current) ? current : []),
        ...(Array.isArray(alternate) && alternate !== current ? alternate : [])];
      return steps.flatMap((step) => {
        const { modifiedToolCall, toolCall } = step?.metadata ?? {};
        return isHandoff(modifiedToolCall) || isHandoff(toolCall)
          ? [toolCall?.id || modifiedToolCall?.id || button] : [];
      });
    }
    return [];
  }

  function rememberChoice(event) {
    if (!event.isTrusted) return;
    const button = event.target.closest?.(toggle);
    if (!button?.closest(view)) return;
    const closing = button.getAttribute('aria-expanded') === 'true';
    for (const key of handoffKeys(button)) {
      if (closing) manual.add(key);
      else manual.delete(key);
    }
  }

  function refresh() {
    if (location.pathname !== pathname) return dispose();
    for (const el of document.querySelectorAll(obsoleteCard)) el.remove();
    for (const button of document.querySelectorAll(selector)) {
      if (button.disabled || button.getAttribute('aria-expanded') !== 'false') continue;
      const keys = handoffKeys(button);
      if (!keys.length || keys.every((key) => manual.has(key))) continue;
      if (performance.now() - (attempts.get(button) ?? -Infinity) < 300) continue;
      attempts.set(button, performance.now());
      button.click();
    }
  }

  function schedule() {
    if (timer !== undefined) return;
    timer = setTimeout(() => { timer = undefined; refresh(); }, 60);
  }

  function dispose() {
    observer.disconnect();
    clearTimeout(timer);
    document.removeEventListener('click', rememberChoice, true);
    globalThis.navigation?.removeEventListener('navigatesuccess', refresh);
    globalThis.opencodeInlineCards = undefined;
  }

  const observer = new MutationObserver(schedule);
  observer.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-expanded'] });
  document.addEventListener('click', rememberChoice, true);
  globalThis.navigation?.addEventListener('navigatesuccess', refresh);
  globalThis.opencodeInlineCards = { pathname, refresh, dispose };
  refresh();
}

function startDesktopCards(appData) {
  if (!appData) return () => {};
  const endpoints = path.join(appData, 'Antigravity', 'DevToolsActivePort');
  const clients = new Map();
  let timer;
  let closed = false;

  async function update({ pathname, address }) {
    const client = clients.get(address) ?? connect(address);
    clients.set(address, client);
    try {
      const reply = await client.call('Runtime.evaluate', {
        expression: '(' + keepInlineCardsOpen.toString() + ')(' + JSON.stringify(pathname) + ')',
      });
      if (reply.exceptionDetails) throw new Error('无法保持原会话卡片展开。');
    } catch {
      client.close();
      clients.delete(address);
    }
  }

  async function refresh() {
    try {
      const [port, browser] = (await readFile(endpoints, 'utf8')).trim().split(/\r?\n/);
      if (closed || !/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535 ||
          !/^\/devtools\/browser\/[a-f0-9-]+$/i.test(browser)) return;
      const response = await fetch('http://127.0.0.1:' + port + '/json/list', {
        signal: AbortSignal.timeout(1200), redirect: 'error',
      });
      const targets = (await response.json()).map((target) => conversationTarget(target, port)).filter(Boolean);
      if (closed) return;
      const addresses = new Set(targets.map((target) => target.address));
      for (const [address, client] of clients) {
        if (addresses.has(address)) continue;
        client.close();
        clients.delete(address);
      }
      await Promise.allSettled(targets.map(update));
    } catch { /* The normal conversation card is available without a desktop connection. */ }
    finally {
      if (!closed) timer = setTimeout(refresh, 3000).unref();
    }
  }

  void refresh();
  return () => {
    closed = true;
    clearTimeout(timer);
    for (const client of clients.values()) {
      void client.call('Runtime.evaluate', { expression: 'globalThis.opencodeInlineCards?.dispose()' })
        .catch(() => {}).finally(() => client.close());
    }
    clients.clear();
  };
}

export function startConversationCards({ appData, detect = vscodeProcess, watch = watchVSCodeCard, desktop = startDesktopCards }) {
  const active = new Set();
  let closed = false;
  let stopDesktop;
  const editor = detect().then((id) => {
    if (!closed && !id) stopDesktop = desktop(appData);
    return id;
  });
  return {
    handoff(ticket) {
      void editor.then((id) => {
        if (!id || closed) return;
        const child = watch(id, ticket);
        if (!child) return;
        active.add(child);
        child.once('close', () => active.delete(child));
      });
    },
    stop() {
      if (closed) return;
      closed = true;
      stopDesktop?.();
      for (const child of active) child.kill();
      active.clear();
    },
  };
}
