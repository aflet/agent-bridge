import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { conversationTarget, foregroundChoices } from '../src/conversation-cards.mjs';

const port = '54321';
const id = 'ABCD0123'.repeat(4);
const pathname = '/c/11223344-1234-5678-abcd-001122334455';
const address = 'ws://127.0.0.1:' + port + '/devtools/page/' + id;
const page = { type: 'page', id, webSocketDebuggerUrl: address };

test('只有同一张确认卡报告可见后才保持前台，确认后立即交还原任务', async () => {
  let started = false;
  const record = { ticket: 'A', token: 'one', status: 'awaiting_confirmation' };
  const foreground = foregroundChoices({ started: () => started, read: () => record }, 60);
  let released = false;
  const pending = foreground.hold(record).then(result => { released = true; return result; });
  foreground.visible('A', 'one');
  await delay(140);
  assert.equal(released, false);
  started = true;
  assert.equal(await pending, undefined);
});

test('宿主等待返回才渲染时发回确认卡，其他窗口和过期凭据不能挂起交接', async () => {
  const record = { ticket: 'A', token: 'one', status: 'awaiting_confirmation' };
  const foreground = foregroundChoices({ started: () => false, read: () => record }, 60);
  const pending = foreground.hold(record, AbortSignal.timeout(2000));
  foreground.visible('B', 'one');
  foreground.visible('A', 'wrong');
  assert.equal(await pending, record);
  const cancelled = foreground.hold(record);
  foreground.visible('A', 'one');
  record.status = 'cancelled';
  assert.equal((await cancelled).status, 'cancelled');
});

test('Antigravity HTTP and HTTPS conversations both keep the handoff visible', () => {
  for (const protocol of ['http', 'https']) {
    const url = protocol + '://127.0.0.1:34567' + pathname + '?view=chat';
    assert.deepEqual(conversationTarget({ ...page, url }, port), { pathname, address });
  }
});

test('ignore other pages, malformed entries and mismatched local targets', () => {
  const url = 'http://127.0.0.1:34567' + pathname;
  for (const other of [
    undefined, { ...page, url, type: 'iframe' },
    { ...page, url, id: 'other' },
    { ...page, url, webSocketDebuggerUrl: address + '0' },
    { ...page, url, webSocketDebuggerUrl: address.replace(port, '34567') },
    { ...page, url: url.replace('http:', 'file:') },
    { ...page, url: url.replace('127.0.0.1', 'example.org') },
    { ...page, url: url.replace('34567', '34567@example.org') },
    { ...page, url: url.replace('34567', '98765') },
    { ...page, url: url.replace(pathname, '/settings') },
    { ...page, url: url + '/files' },
  ]) assert.equal(conversationTarget(other, port), undefined);
});
