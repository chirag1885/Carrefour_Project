const assert = require('node:assert/strict');
const test = require('node:test');

process.env.JWT_SECRET ??= 'local-stock-write-tests-only';
const { StockWriteService } = require('../dist/admin/stock-write.service.js');

function stockFixture(initialInventory) {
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
  const service = new StockWriteService({ tx: fn => fn(client) }, { stockWriteTotal: { inc() {} } });
  return { service, events };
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
