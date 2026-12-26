import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { vscodeProcess, watchVSCodeCard, watchDesktopCard } from './vscode-cards.mjs';

const conversationPath = /^\/c\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/?$/i;

// Hosts that mount the app on tool input can leave the handoff in the
// foreground until the person decides. Hosts that only render on tool
// result must receive the receipt promptly, otherwise they would deadlock.
export function foregroundChoices(choices, graceMs = 1500) {
  const waiting = new Map();
  return {
    visible(ticket, token) {
      const entry = waiting.get(ticket);
      if (entry && entry.token === token) entry.visible = true;
    },
    async hold(record, signal) {
      const { ticket, token } = record;
      if (record.status !== 'awaiting_confirmation' || waiting.has(ticket)) return record;
      const entry = { token, visible: false };
      waiting.set(ticket, entry);
      const deadline = Date.now() + graceMs;
      try {
        while (entry.visible || Date.now() < deadline) {
          await delay(entry.visible ? 250 : 80, undefined, { signal });
          if (choices.started(ticket)) return;
          const current = choices.read(ticket);
          if (current?.status !== 'awaiting_confirmation' || current.token !== token) return current;
        }
        return record;
      } finally { waiting.delete(ticket); }
    },
  };
}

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
  if (state?.pathname === pathname && state.pinned) {
    state.refresh();
    return;
  }
  state?.dispose();

  const view = '[data-testid="conversation-view"]';
  const toggle = '[data-testid="worked-for-collapsible"]';
  const selector = view + ' ' + toggle;
  const obsoleteCard = '[data-opencode-conversation-status]';
  const pinned = new Map();
  const attempts = new WeakMap();
  let timer, retry;

  function isHandoff(call) {
    if (/^mcp_opencode[-_]executor_runner_opencode_(?:execute_plan|delegate|session_config)$/.test(call?.name ?? '')) return true;
    if (call?.name !== 'call_mcp_tool') return false;
    try {
      const args = call.args ?? JSON.parse(call.argumentsJson);
      return /^opencode[-_]executor_runner$/.test(args.ServerName ?? '') &&
        ['opencode_execute_plan', 'opencode_delegate', 'opencode_session_config'].includes(args.ToolName);
    } catch { return false; }
  }

  function hasHandoff(button) {
    // The collapsed DOM contains only the toggle. The host segment identifies
    // the tools in the group, including the alternate fiber during updates.
    const fiberKey = Object.keys(button).find((key) => key.startsWith('__reactFiber$'));
    for (let node = button[fiberKey], depth = 0; node && depth < 20; node = node.return, depth++) {
      const current = node.memoizedProps?.segment?.steps;
      const alternate = node.alternate?.memoizedProps?.segment?.steps;
      if (!Array.isArray(current) && !Array.isArray(alternate)) continue;
      // A recycled row can still have the previous reply in its alternate.
      const steps = Array.isArray(current) ? current : alternate;
      return steps.some((step) => {
        const { modifiedToolCall, toolCall } = step?.metadata ?? {};
        return isHandoff(modifiedToolCall) || isHandoff(toolCall);
      });
    }
    return false;
  }

  function preventFold(event) {
    if (location.pathname !== pathname) return dispose();
    if (event.type === 'keydown' && ![' ', 'Enter'].includes(event.key)) return;
    const button = event.target.closest?.(toggle);
    if (!button?.closest(view) || button.getAttribute('aria-expanded') !== 'true' || !hasHandoff(button)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function release(button) {
    const previous = pinned.get(button);
    if (!previous) return;
    for (const [key, value] of Object.entries(previous)) {
      if (value === null) button.removeAttribute(key);
      else button.setAttribute(key, value);
    }
    pinned.delete(button);
  }

  function refresh() {
    if (location.pathname !== pathname) return dispose();
    for (const el of document.querySelectorAll(obsoleteCard)) el.remove();
    for (const button of pinned.keys()) {
      if (!button.isConnected || !button.matches(selector) || !hasHandoff(button)) release(button);
    }
    for (const button of document.querySelectorAll(selector)) {
      if (!hasHandoff(button)) continue;
      if (!pinned.has(button)) {
        pinned.set(button, { 'aria-disabled': button.getAttribute('aria-disabled'), tabindex: button.getAttribute('tabindex') });
      }
      if (button.getAttribute('aria-expanded') === 'true') {
        button.setAttribute('aria-disabled', 'true');
        button.setAttribute('tabindex', '-1');
        continue;
      }
      if (button.disabled || button.getAttribute('aria-expanded') !== 'false') continue;
      if (performance.now() - (attempts.get(button) ?? -Infinity) < 100) {
        retry ??= setTimeout(() => { retry = undefined; refresh(); }, 105);
        continue;
      }
      release(button);
      attempts.set(button, performance.now());
      button.click();
    }
  }

  function schedule() {
    if (timer !== undefined) return;
    timer = setTimeout(() => { timer = undefined; refresh(); }, 16);
  }

  function dispose() {
    observer.disconnect();
    clearTimeout(timer);
    clearTimeout(retry);
    for (const button of pinned.keys()) release(button);
    for (const type of events) document.removeEventListener(type, preventFold, true);
    globalThis.navigation?.removeEventListener('navigatesuccess', refresh);
    globalThis.opencodeInlineCards = undefined;
  }

  const observer = new MutationObserver(schedule);
  observer.observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-expanded', 'disabled'] });
  const events = ['pointerdown', 'mousedown', 'click', 'keydown'];
  for (const type of events) document.addEventListener(type, preventFold, true);
  globalThis.navigation?.addEventListener('navigatesuccess', refresh);
  globalThis.opencodeInlineCards = { pathname, pinned: true, refresh, dispose };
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

export function startConversationCards({ appData, detect = vscodeProcess, watch = watchVSCodeCard,
  watchDesktop = watchDesktopCard, desktop = startDesktopCards, isActive = () => true }) {
  const active = new Map();
  let closed = false;
  let stopDesktop;
  const editor = detect().then((id) => {
    if (!closed && !id) stopDesktop = desktop(appData);
    return id;
  });
  function release(ticket) {
    const child = active.get(ticket);
    active.delete(ticket);
    child?.kill();
  }
  const maintenance = setInterval(() => {
    for (const ticket of active.keys()) {
      try { if (!isActive(ticket)) release(ticket); }
      catch { /* Recheck a temporarily unavailable record next time. */ }
    }
  }, 3000).unref();
  return {
    release,
    handoff(ticket, conversationId) {
      if (closed || active.has(ticket)) return;
      // A cancellation can arrive before Windows finishes host detection.
      active.set(ticket, undefined);
      void editor.then((id) => {
        if (closed || !active.has(ticket)) return;
        // Desktop builds without DevToolsActivePort still expose an exact
        // local conversation URL and ticket in Windows accessibility.
        const child = id ? watch(id, ticket) : conversationId && watchDesktop(conversationId, ticket);
        if (!child) return release(ticket);
        active.set(ticket, child);
        child.once('close', () => {
          if (active.get(ticket) === child) active.delete(ticket);
        });
      });
    },
    stop() {
      if (closed) return;
      closed = true;
      stopDesktop?.();
      clearInterval(maintenance);
      for (const child of active.values()) child?.kill();
      active.clear();
    },
  };
}
