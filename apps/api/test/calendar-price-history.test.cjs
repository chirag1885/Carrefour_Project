const assert = require('node:assert/strict');
const { test } = require('node:test');
const { PGlite } = require('@electric-sql/pglite');

process.env.JWT_SECRET ??= 'local-price-history-tests';
const { InsightsService } = require('../dist/insights/insights.service');
const { lowestPriceBadges } = require('../dist/catalogue/badges');

test('daily history carries observed prices forward and badges use coverage plus intraday lows', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      SET TIME ZONE 'America/New_York';
      CREATE TABLE products (
        id bigint, sku text, name_en text, name_ar text, category text,
        subcategory text, brand text, image_url text, current_price numeric,
        list_price numeric, currency char(3), total_stock int, is_active boolean
      );
      INSERT INTO products (id, current_price, currency, is_active) VALUES
        (1, 800, 'AED', true), (2, 700, 'AED', true), (3, 500, 'AED', true), (4, 500, 'AED', true);
      CREATE TABLE price_history (
        product_id bigint, price numeric, recorded_at timestamptz, event_id uuid DEFAULT gen_random_uuid()
      );
      INSERT INTO price_history (product_id, price, recorded_at)
      SELECT id, price, date_trunc('day', now(), 'UTC') + hours * interval '1 hour'
        FROM (VALUES (1,800,-192), (1,600,-60), (1,800,-52), (2,700,-198),
                     (3,500,-2160), (3,700,-48), (4,500,-6)) AS fixture(id,price,hours);
    `);
    const service = new InsightsService(db);
    const { points } = await service.priceHistory('1', '7d');
    assert.equal(points.length, 7);
    assert.ok(points.every(p => p.at.endsWith('T00:00:00.000Z')));
    assert.deepEqual(points.map(p => p.price), Array(7).fill(800));
    assert.equal(points[3].minPrice, 600);

    const sparse = await service.priceHistory('4', '15d');
    assert.equal(sparse.points.length, 15);
    assert.equal(sparse.points[0].price, null);
    assert.equal(sparse.points.at(-1).price, 500);
    assert.equal((await service.priceHistory('3', '90d')).points[0].price, 500);

    const badges = await lowestPriceBadges(db, [
      { id: '1', current_price: '800' }, { id: '2', current_price: '700' },
      { id: '3', current_price: '700' }, { id: '4', current_price: '500' },
    ]);
    assert.deepEqual([...badges], [
      ['1', []], ['2', ['Lowest in 90 days']], ['3', []], ['4', []],
    ]);
  } finally {
    await db.close();
  }
});
