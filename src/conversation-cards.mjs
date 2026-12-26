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
// Only protect groups with a matching, undecided handoff. Tool names alone
// also match completed runs and earlier turns in the same chat.
export function keepInlineCardsOpen(pathname, pending = [], owner = 'local') {
  const state = globalThis.opencodeInlineCards;
  if (location.pathname !== pathname) return;
  if (state?.pathname === pathname && state.sync) {
    state.sync(owner, pending);
    return;
  }
  state?.dispose();
  if (!pending.length) return;

  const view = '[data-testid="conversation-view"]';
  const toggle = '[data-testid="worked-for-collapsible"]';
  const selector = view + ' ' + toggle;
  const obsoleteCard = '[data-opencode-conversation-status]';
  const pinned = new Map();
  const attempts = new WeakMap();
  const sources = new Map();
  const requests = new Set();
  const tickets = new Set();
  let timer, retry;

  // More than one MCP process can be connected to the same conversation.
  // Each owns only its pending choices. Drop a stale pin if a server exits
  // without a chance to release it, e.g. during a host restart.
  function sync(id, choices) {
    clearTimeout(sources.get(id)?.timeout);
    if (choices.length) {
      sources.set(id, { choices, timeout: setTimeout(() => sync(id, []), 10000) });
    } else sources.delete(id);
    if (!sources.size) return dispose();
    requests.clear();
    tickets.clear();
    for (const source of sources.values()) {
      for (const { ticket, requestId } of source.choices) {
        if (ticket) tickets.add(ticket);
        if (requestId) requests.add(requestId);
      }
    }
    refresh();
  }

  function tool(call) {
    if (!call) return;
    const parse = value => typeof value === 'string' ? JSON.parse(value) : value;
    try {
      const args = parse(call.args ?? call.argumentsJson);
      if (call.name === 'call_mcp_tool') {
        if (!/^opencode[-_]executor_runner$/.test(args?.ServerName ?? '')) return;
        return { name: args.ToolName, args: parse(args.Arguments) };
      }
      const direct = /^mcp_opencode[-_]executor_runner_(opencode_\w+)$/.exec(call.name ?? '');
      if (direct) return { name: direct[1], args };
    } catch { /* Partially streamed arguments have no reliable identity yet. */ }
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
      let hasExecution = false, matchingWait = false;
      for (const step of steps) {
        const { modifiedToolCall, toolCall } = step?.metadata ?? {};
        const call = tool(modifiedToolCall) ?? tool(toolCall);
        if (call?.name === 'opencode_execute_plan' || call?.name === 'opencode_delegate') {
          if (requests.has(call.args?.requestId)) return true;
          hasExecution = true;
        } else if (call?.name === 'opencode_await_result' && tickets.has(call.args?.ticket)) {
          matchingWait = true;
        }
      }
      // A standalone background wait has no confirmation UI.
      return hasExecution && matchingWait;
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
    for (const source of sources.values()) clearTimeout(source.timeout);
    sources.clear();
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
  globalThis.opencodeInlineCards = { pathname, sync, dispose };
  sync(owner, pending);
}

// Only send the two public identifiers needed to identify a pending turn.
// In particular, never send the launch token, plan or filesystem paths.
export function pendingForPage(active, pathname) {
  const conversation = conversationPath.exec(pathname)?.[1]?.toLowerCase();
  const pending = [];
  if (conversation) {
    for (const [ticket, entry] of active) {
      if (entry.conversationId === conversation) pending.push({ ticket, requestId: entry.requestId });
    }
  }
  return pending;
}

function startDesktopCards(appData, active) {
  if (!appData) return;
  const endpoints = path.join(appData, 'Antigravity', 'DevToolsActivePort');
  const clients = new Map();
  let timer;
  let closed = false, refreshing = false;

  async function update({ pathname, address }) {
    const pending = closed ? [] : pendingForPage(active, pathname);
    const previous = clients.get(address);
    if (!pending.length && !previous) return;
    const client = previous?.client ?? connect(address);
    if (pending.length) clients.set(address, { pathname, address, client });
    else clients.delete(address);
    try {
      const params = JSON.stringify([pathname, pending, process.pid]);
      const reply = await client.call('Runtime.evaluate', {
        expression: '(' + keepInlineCardsOpen.toString() + ')(...' + params + ')',
      });
      if (reply.exceptionDetails) throw new Error('无法保持原会话卡片展开。');
    } catch {
      client.close();
      if (clients.get(address)?.client === client) clients.delete(address);
    } finally {
      if (!pending.length) client.close();
    }
  }

  async function refresh() {
    if (refreshing || closed || !active.size) return;
    refreshing = true;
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
      for (const [address, { client }] of clients) {
        if (addresses.has(address)) continue;
        client.close();
        clients.delete(address);
      }
      await Promise.allSettled(targets.map(update));
    } catch { /* The normal conversation card is available without a desktop connection. */ }
    finally {
      refreshing = false;
      if (!closed && active.size) timer = setTimeout(refresh, 3000).unref();
    }
  }

  function sync() {
    clearTimeout(timer);
    // Send removals immediately, without waiting for the next discovery poll.
    for (const target of [...clients.values()]) void update(target);
    if (!closed && active.size) void refresh();
  }
  return { sync, stop() { closed = true; sync(); } };
}

export function startConversationCards({ appData, detect = vscodeProcess, watch = watchVSCodeCard,
  watchDesktop = watchDesktopCard, desktop = startDesktopCards, isPending = () => true }) {
  const active = new Map();
  let closed = false;
  let pages;
  const editor = detect().then((id) => {
    if (!closed && !id) pages = desktop(appData, active);
    return id;
  });
  function release(ticket) {
    const entry = active.get(ticket);
    if (!entry) return;
    active.delete(ticket);
    entry.child?.kill();
    pages?.sync();
  }
  // Other MCP processes can confirm the same card. Never wait for the
  // worker's result to stop the watcher, even for a long queued job.
  const maintenance = setInterval(() => {
    for (const ticket of active.keys()) {
      try { if (!isPending(ticket)) release(ticket); }
      catch { /* Recheck a temporarily unavailable record next time. */ }
    }
  }, 500).unref();
  return {
    release,
    handoff(ticket, conversationId, requestId) {
      if (closed || active.has(ticket)) return;
      // A cancellation can arrive before Windows finishes host detection.
      const entry = { conversationId, requestId };
      active.set(ticket, entry);
      void editor.then((id) => {
        if (closed || active.get(ticket) !== entry) return;
        try { if (!isPending(ticket)) return release(ticket); }
        catch { return release(ticket); }
        pages?.sync();
        // Desktop builds without DevToolsActivePort still expose an exact
        // local conversation URL and ticket in Windows accessibility.
        const child = id ? watch(id, ticket) : conversationId && watchDesktop(conversationId, ticket);
        if (!child) return;
        entry.child = child;
        child.once('close', () => {
          entry.child = undefined;
          if (id && active.get(ticket) === entry) active.delete(ticket);
        });
      });
    },
    stop() {
      if (closed) return;
      closed = true;
      pages?.stop();
      clearInterval(maintenance);
      for (const { child } of active.values()) child?.kill();
      active.clear();
    },
  };
}
