const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { before, after, test } = require('node:test');
const { PGlite } = require('@electric-sql/pglite');
const { pg_trgm } = require('@electric-sql/pglite/contrib/pg_trgm');
const { NestFactory } = require('@nestjs/core');
const { Module } = require('@nestjs/common');

process.env.JWT_SECRET ??= 'local-recommendation-tests';
const { InsightsController } = require('../dist/insights/insights.controller');
const { InsightsService } = require('../dist/insights/insights.service');
const { CartService } = require('../dist/cart/cart.service');
const { WishlistService } = require('../dist/wishlist/wishlist.service');

const userId = '10000000-0000-4000-8000-000000000001';
const db = new PGlite({ extensions: { pg_trgm }, parsers: { 20: String } });
const repo = { query: db.query.bind(db), tx: (fn) => db.transaction(fn) };
const cart = new CartService(repo);
const wishlist = new WishlistService(repo, cart);
let app, url;

before(async () => {
  await db.exec(`
    CREATE EXTENSION pg_trgm;
    CREATE TABLE products (
      id bigint PRIMARY KEY, sku text, name_en text, name_ar text, category text, subcategory text,
      brand text, image_url text, current_price numeric DEFAULT 100, list_price numeric,
      currency char(3) DEFAULT 'AED', total_stock int, is_active boolean DEFAULT true
    );
    CREATE TABLE stores (id integer PRIMARY KEY);
    CREATE TABLE users (id uuid PRIMARY KEY, home_store_id int);
    CREATE TABLE inventory (product_id bigint, store_id int, qty int, PRIMARY KEY(product_id, store_id));
    CREATE TABLE price_history (product_id bigint, recorded_at timestamptz, price numeric, event_id uuid DEFAULT gen_random_uuid());
    INSERT INTO stores VALUES (7), (8);
    INSERT INTO users VALUES ('${userId}', 7);
    INSERT INTO products (id, name_en, category, total_stock) VALUES
      (1, 'Phone', 'Phones', 2), (2, 'Phone Mini', 'Phones', 8), (3, 'Phone XL', 'Phones', 5),
      (4, 'Sold out', 'Phones', 0), (5, 'Laptop', 'Laptops', 9), (6, 'Inactive', 'Phones', 9),
      (7, 'Phone Plus', 'Phones', 1), (8, 'Phone Max', 'Phones', 2), (9, 'Phone Pro', 'Phones', 1);
    UPDATE products SET is_active = false WHERE id = 6;
    INSERT INTO inventory VALUES (1,8,2), (2,7,4), (2,8,4), (3,7,0), (3,8,5), (4,7,0),
                                 (5,7,9), (6,7,9), (7,7,1), (8,8,2), (9,8,1);
  `);
  await db.exec(readFileSync(join(__dirname, '../../../db/migrations/20261121_002_wishlist_commerce.sql'), 'utf8'));
  class TestModule {}
  Module({ controllers: [InsightsController], providers: [{ provide: InsightsService, useValue: new InsightsService(repo) }] })(TestModule);
  app = await NestFactory.create(TestModule, { logger: false });
  app.setGlobalPrefix('api/v1');
  await app.listen(0, '127.0.0.1');
  url = (await app.getUrl()) + '/api/v1/products/1/similar';
});
after(async () => { await app?.close(); await db.close(); });

test('similar HTTP endpoint filters category, source, activity and global stock and bounds the result', async () => {
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).length, 4);
  const all = await (await fetch(url + '?limit=20')).json();
  assert.deepEqual(all.map(p => p.id).sort(), ['2', '3', '7', '8', '9']);
  assert.ok(all.every(p => p.availableQty === p.totalStock && p.storeId === null));
  assert.equal((await fetch(url + '?limit=21')).status, 400);
});

test('store query returns only available local inventory, handles missing rows and honors limit', async () => {
  const all = await (await fetch(url + '?storeId=7')).json();
  assert.deepEqual(all.map(p => p.id).sort(), ['2', '7']);
  const mini = all.find(p => p.id === '2');
  assert.equal(mini.availableQty, 4);
  assert.equal(mini.storeId, 7);
  assert.equal(mini.name, 'Phone Mini');
  assert.equal(mini.slug, '2');
  assert.equal(mini.price, 100);
  const one = await (await fetch(url + '?storeId=7&limit=1')).json();
  assert.deepEqual(one, all.slice(0, 1));
  assert.deepEqual(await (await fetch(url + '?storeId=99')).json(), []);
  assert.equal((await fetch(url + '?storeId=-1')).status, 400);
});

test('swapping uses total stock, preserves quantity, and keeps the original on a failed replacement', async () => {
  const id = await cart.ensureCart(repo, userId);
  await db.query('INSERT INTO cart_items(cart_id,product_id,qty,price_at_add) VALUES ($1,4,2,100),($1,2,1,100)', [id]);
  const before = await cart.getMyCart(userId);
  assert.equal(before.items.find(i => i.product.id === '4').availableQty, 0);
  await assert.rejects(cart.swapItem(userId, '4', '7'), { code: 'INSUFFICIENT_STOCK' });
  assert.deepEqual(await cart.getMyCart(userId), before);
  const after = await cart.swapItem(userId, '4', '2');
  assert.deepEqual(after.items.map(i => [i.product.id, i.quantity, i.availableQty, i.storeId]), [['2', 3, 8, null]]);
  await assert.rejects(cart.swapItem(userId, '4', '2'), { code: 'CART_ITEM_NOT_FOUND' });
  const added = await cart.addItem(userId, { productId: '3', quantity: 5, storeId: 7 });
  assert.equal(added.items.find(i => i.product.id === '3').availableQty, 5);
  await assert.rejects(cart.setQuantity(userId, '3', { quantity: 6 }), { code: 'INSUFFICIENT_STOCK' });
});

test('wishlist visibility follows the tracked store and saving an alternative preserves the original alert', async () => {
  const { rows: [list] } = await db.query("INSERT INTO wishlists(user_id,name) VALUES ($1,'Phones') RETURNING id", [userId]);
  await wishlist.addItem(userId, list.id, { productId: '1', storeId: 7, notifyOnRestock: true });
  await wishlist.addItem(userId, list.id, { productId: '2', storeId: 7 });
  await wishlist.addItem(userId, list.id, { productId: '3' });
  const { items } = await wishlist.listItems(userId, list.id, { limit: 20 });
  const item = items.find(i => i.product.id === '1');
  assert.equal(item.notifyOnRestock, true);
  assert.equal(item.availableQty, 0);
  assert.equal(items.find(i => i.product.id === '3').availableQty, 5);
});
