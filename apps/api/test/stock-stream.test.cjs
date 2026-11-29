const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { streamNotifications } = require('../dist/notifications/notification-stream');

for (const stock of [undefined, '1']) {
  test('stock stream opt-in ' + String(stock), async () => {
    const frames = [], calls = [];
    const sub = Object.assign(new EventEmitter(), {
      status: 'ready', async connect() {}, disconnect() {},
      async subscribe(...channels) { calls.push(channels); },
      async unsubscribe(...channels) { calls.push(channels); },
    });
    const req = Object.assign(new EventEmitter(), { query: { stock }, accessExpiresAt: Date.now() + 60000 });
    const res = Object.assign(new EventEmitter(), {
      set() {}, flushHeaders() {}, end() {}, write(frame) { frames.push(frame); return true; },
    });
    const channels = stock ? ['user:alice', 'catalogue:stock-changed'] : ['user:alice'];
    try {
      await streamNotifications({ duplicate: () => sub }, 'alice', req, res);
      sub.emit('message', 'user:bob', '{"type":"notification.created","notificationId":"private"}');
      sub.emit('message', 'catalogue:stock-changed', 'invalid');
      sub.emit('message', 'catalogue:stock-changed', '42');
      sub.emit('message', 'user:alice', '{"type":"notification.created","notificationId":"n1"}');
      const expected = ['event: ready\ndata: {}\n\n'];
      if (stock) expected.push('event: stock.changed\ndata: {"productId":"42"}\n\n');
      expected.push('data: {"type":"notification.created","notificationId":"n1"}\n\n');
      assert.deepEqual(frames, expected);
    } finally {
      req.emit('close');
    }
    assert.deepEqual(calls, [channels, channels]);
  });
}


test('price stream only forwards changes for the requested product', async () => {
  const frames = [];
  const sub = Object.assign(new EventEmitter(), {
    status: 'ready', async connect() {}, disconnect() {},
    async subscribe(...channels) { assert.deepEqual(channels, ['user:alice', 'catalogue:price-changed:42']); },
    async unsubscribe(...channels) { assert.deepEqual(channels, ['user:alice', 'catalogue:price-changed:42']); },
  });
  const req = Object.assign(new EventEmitter(), { query: { productId: '42' }, accessExpiresAt: Date.now() + 60000 });
  const res = Object.assign(new EventEmitter(), {
    set() {}, flushHeaders() {}, end() {}, write(frame) { frames.push(frame); return true; },
  });
  try {
    await streamNotifications({ duplicate: () => sub }, 'alice', req, res);
    sub.emit('message', 'catalogue:price-changed:43', '43');
    sub.emit('message', 'catalogue:price-changed:42', '43');
    sub.emit('message', 'catalogue:price-changed:42', '42');
    assert.deepEqual(frames, ['event: ready\ndata: {}\n\n', 'event: price.changed\ndata: {"productId":"42"}\n\n']);
  } finally {
    res.emit('close');
  }
});
