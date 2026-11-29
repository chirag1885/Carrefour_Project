const assert = require('node:assert/strict');
const { test } = require('node:test');

process.env.JWT_SECRET ??= 'local-live-price-write-test';
const { PriceWriteService } = require('../dist/admin/price-write.service');

test('price updates clear cached data and notify only after a successful changed-price commit', async () => {
  const row = { id: '42', sku: '42', currency: 'AED', current_price: '100.00', list_price: null };
  let committed = false;
  let rejectCommit = false;
  const writes = [];
  const db = {
    async tx(work) {
      committed = false;
      const result = await work({
        async query(sql) {
          return { rows: [sql.includes('FOR UPDATE') ? row : { ...row, current_price: '80.00' }] };
        },
      });
      if (rejectCommit) throw new Error('commit failed');
      committed = true;
      return result;
    },
  };
  const metrics = { priceWriteDuration: { startTimer: () => () => {} }, priceWriteTotal: { inc() {} } };
  const redis = { client: {
    status: 'ready',
    async eval(script, ...args) {
      assert.equal(committed, true);
      assert.ok(script.indexOf("'DEL'") < script.indexOf("'PUBLISH'"));
      writes.push(args);
    },
  } };
  const service = new PriceWriteService(db, metrics, redis);
  assert.equal((await service.setPrice('42', { price: 80, source: 'admin' }, 'admin')).currentPrice, 80);
  assert.deepEqual(writes, [[2, 'product:42', 'lock:product:42', 'catalogue:price-changed:42', '42']]);
  await service.setPrice('42', { price: 100, source: 'admin' }, 'admin');
  rejectCommit = true;
  await assert.rejects(service.setPrice('42', { price: 80, source: 'admin' }, 'admin'), /commit failed/);
  assert.equal(writes.length, 1);
});
