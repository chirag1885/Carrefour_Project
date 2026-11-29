const assert = require('node:assert/strict');
const test = require('node:test');

process.env.JWT_SECRET ??= 'local-stock-write-tests-only';
const { StockWriteService } = require('../dist/admin/stock-write.service.js');

function stockFixture(initialInventory, commit = () => {}) {
  const inventory = new Map(initialInventory);
  const product = {
    id: '42', sku: 'LAPTOP', name_en: 'Laptop', name_ar: null, category: 'Electronics',
    subcategory: 'Laptops', brand: null, image_url: null, current_price: '3000.00',
    list_price: null, currency: 'AED', total_stock: [...inventory.values()].reduce((sum, qty) => sum + qty, 0),
  };
  const events = [];

  const client = {
    async query(sql, params) {
      if (sql.includes('FROM products')) {
        assert.match(sql, /FOR UPDATE/);
        return { rows: [{ ...product }] };
      }
      if (sql.includes('FROM stores')) return { rowCount: inventory.has(params[0]) ? 1 : 0 };
      if (sql.includes('FROM inventory')) {
        const [, storeId] = params;
        const rows = storeId === undefined
          ? [...inventory].sort(([a], [b]) => a - b).map(([id, qty]) => ({ store_id: id, qty }))
          : [{ qty: inventory.get(storeId) }];
        return { rows };
      }

      assert.match(sql, /INSERT INTO outbox_events/);
      const [, storeId, quantity, eventId, payload, delta] = params;
      const event = JSON.parse(payload);
      assert.equal(event.event_id, eventId);
      assert.equal(event.event_type, 'stock.changed');
      events.push(event);
      inventory.set(storeId, quantity);
      product.total_stock += delta;
      return { rows: [{ ...product }] };
    },
  };
  const published = [];
  const service = new StockWriteService(
    { tx: async fn => { const result = await fn(client); commit(); return result; } },
    { stockWriteTotal: { inc() {} } },
    { client: { status: 'ready', async publish(channel, message) { published.push([channel, message]); } } },
  );
  return { service, events, published };
}

test('restocking several stores from zero marks exactly the first store event', async () => {
  const { service, events } = stockFixture([[7, 0], [9, 0], [11, 0]]);

  const product = await service.setStock('42', { quantity: 20 }, 'admin');

  assert.equal(product.totalStock, 20);
  assert.deepEqual(events.map(event => [event.store_id, event.new_qty, event.product_became_available]), [
    [7, 7, true], [9, 7, false], [11, 6, false],
  ]);
  assert.equal(new Set(events.map(event => event.event_id)).size, 3);
});

test('adjusting stock while the product is available leaves every event unmarked', async () => {
  const { service, events } = stockFixture([[7, 5], [9, 5], [11, 0]]);

  assert.equal((await service.setStock('42', { quantity: 20 }, 'admin')).totalStock, 20);
  assert.equal((await service.setStock('42', { storeId: 11, quantity: 3 }, 'admin')).totalStock, 23);

  assert.deepEqual(events.map(event => [event.store_id, event.old_qty, event.new_qty, event.product_became_available]), [
    [7, 5, 10, false], [9, 5, 10, false], [11, 0, 3, false],
  ]);
});


test('a multi-store sellout publishes one stock hint; repeated and uncommitted changes publish none', async () => {
  const { service, published } = stockFixture([[7, 2], [9, 3]]);
  await service.setStock('42', { quantity: 0 }, 'admin');
  await service.setStock('42', { quantity: 0 }, 'admin');
  assert.deepEqual(published, [['catalogue:stock-changed', '42']]);

  const rollback = stockFixture([[7, 1]], () => { throw new Error('commit failed'); });
  await assert.rejects(rollback.service.setStock('42', { quantity: 0 }, 'admin'), /commit failed/);
  assert.deepEqual(rollback.published, []);
});

test('an overall stock drop carries total quantities on one store event', async () => {
  const { service, events } = stockFixture([[7, 4], [9, 4]]);
  await service.setStock('42', { quantity: 4 }, 'admin');
  assert.equal(events.length, 2);
  assert.deepEqual(events.filter(event => event.old_total_qty !== undefined)
    .map(event => [event.old_total_qty, event.new_total_qty]), [[8, 4]]);
});
