import test from 'node:test';
import assert from 'node:assert/strict';
import { conversationTarget } from '../src/conversation-cards.mjs';

const port = '54321';
const id = 'ABCD0123'.repeat(4);
const pathname = '/c/11223344-1234-5678-abcd-001122334455';
const address = 'ws://127.0.0.1:' + port + '/devtools/page/' + id;
const page = { type: 'page', id, webSocketDebuggerUrl: address };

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
