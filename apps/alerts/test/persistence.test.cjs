const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { enqueueEvent, processFanoutPage } = require('../dist/alert-store');
const { dispatchInAppBatch, dispatchEmails, claimEmails, finalizeEmail } = require('../dist/delivery-store');
const user = 'bf76f029-d58c-423b-b1b8-c200c272e481';
const event = {
  event_id:'c2b0439a-6257-4dbf-8a27-ea33b243fade',schema_version:1,
  occurred_at:new Date().toISOString(),event_type:'price.changed',product_id:42,
  sku:'LAPTOP',old_price:3000,new_price:2500,currency:'AED',source:'admin',
};
const scalingMigration = readFileSync(resolve(__dirname, '../../../db/migrations/20261129_001_notification_pipeline.sql'), 'utf8');

async function enqueueAndDrain(atomic, e) {
  await atomic(c => enqueueEvent(c, e));
  let count = 0;
  let page;
  while ((page = await atomic(c => processFanoutPage(c)))) count += page.count;
  return count;
}

async function fixture(t, migrate = true) {
  const db = new PGlite();
  t.after(()=>db.close());
  await db.exec(`
    CREATE TABLE users(id uuid PRIMARY KEY,email text,locale text,timezone text);
    CREATE TABLE user_preferences(user_id uuid PRIMARY KEY REFERENCES users(id),
      channel_in_app boolean DEFAULT true,channel_email boolean DEFAULT true,
      min_drop_percent numeric DEFAULT 2,
      delivery_mode text DEFAULT 'instant',quiet_start time,quiet_end time,digest_hour_local smallint DEFAULT 9);
    CREATE TABLE wishlist_items(id bigserial PRIMARY KEY,user_id uuid,product_id bigint,target_price numeric,
      added_price numeric,notify_on_drop boolean DEFAULT true,notify_on_restock boolean DEFAULT true,
      notify_on_low_stock boolean DEFAULT false,low_stock_threshold int DEFAULT 5,store_id int,
      last_notified_price numeric,last_notified_at timestamptz,added_at timestamptz DEFAULT now()-interval '1 day');
    CREATE TABLE notifications(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_id uuid,type text,product_id bigint,
      payload jsonb,idempotency_key text UNIQUE,status text,deliver_after timestamptz,
      created_at timestamptz DEFAULT now(),read_at timestamptz,clicked_at timestamptz);
    CREATE TABLE notification_deliveries(id bigserial PRIMARY KEY,notification_id uuid REFERENCES notifications(id),
      channel text,status text DEFAULT 'pending',attempts smallint DEFAULT 0,last_error text,sent_at timestamptz,
      UNIQUE(notification_id,channel));
  `);
  await db.exec(readFileSync(resolve(__dirname,'../../../db/migrations/20261124_001_web_email_alerts.sql'),'utf8'));
  if (migrate) await db.exec(scalingMigration);
  await db.query("INSERT INTO users VALUES($1,'customer@example.test','en','Asia/Dubai')",[user]);
  await db.query('INSERT INTO user_preferences(user_id) VALUES($1)',[user]);
  await db.query('INSERT INTO wishlist_items(user_id,product_id,added_price) VALUES($1,42,3000)',[user]);
  // Match node-postgres results while using real PostgreSQL SQL in the embedded engine.
  const atomic = fn=>db.transaction(async trx=>fn({query:async(sql,params=[])=>{
    const r=await trx.query(sql,params);
    return {...r,rowCount:r.rows.length || r.affectedRows || 0};
  }}));
  return {db,atomic};
}
test('redelivery and rollback create one alert and two delivery jobs',async t=>{
  const {db,atomic}=await fixture(t);
  await assert.rejects(atomic(async c=>{await enqueueEvent(c,event);throw new Error('crash');}));
  assert.equal((await db.query('SELECT count(*) n FROM notifications')).rows[0].n,0);
  assert.equal(await enqueueAndDrain(atomic, event),1);
  assert.equal(await enqueueAndDrain(atomic, event),0);
  assert.equal((await db.query('SELECT count(*) n FROM notification_deliveries')).rows[0].n,2);
});

test('restocking multiple stores creates one product-wide alert and preserves matching store alerts', async t => {
  const { db, atomic } = await fixture(t);
  const storeSubscriber = randomUUID();
  // The any-store subscriber also has an older wishlist item tracking the first store.
  await db.query('UPDATE wishlist_items SET store_id=7 WHERE user_id=$1', [user]);
  await db.query("INSERT INTO users VALUES ($1,'store@example.test','en','UTC')", [storeSubscriber]);
  await db.query('INSERT INTO user_preferences(user_id) VALUES ($1)', [storeSubscriber]);
  await db.query(`INSERT INTO wishlist_items(user_id,product_id,added_price,store_id)
    VALUES ($1,42,3000,NULL),($2,42,3000,9)`, [user, storeSubscriber]);

  const first = { event_id: randomUUID(), schema_version: 1, occurred_at: new Date().toISOString(),
    product_id: 42, event_type: 'stock.changed', store_id: 7, old_qty: 0, new_qty: 10,
    product_became_available: true };
  const second = { ...first, event_id: randomUUID(), store_id: 9, product_became_available: false };

  assert.equal(await enqueueAndDrain(atomic, first), 1);
  assert.equal(await enqueueAndDrain(atomic, second), 1);
  assert.equal(await enqueueAndDrain(atomic, first), 0);
  assert.deepEqual((await db.query('SELECT user_id,type FROM notifications ORDER BY type')).rows, [
    { user_id: user, type: 'BACK_IN_STOCK' },
    { user_id: storeSubscriber, type: 'STORE_BACK_IN_STOCK' },
  ]);
});

test('email retry does not repeat web delivery; permanent failure is durable',async t=>{
  const {db,atomic}=await fixture(t);
  await enqueueAndDrain(atomic, event);
  await atomic(dispatchInAppBatch);
  let attempts=0;
  await dispatchEmails(atomic,async()=>{attempts++;throw new Error('temporary');},1);
  let r=await db.query('SELECT channel,status,attempts FROM notification_deliveries ORDER BY channel');
  assert.deepEqual(r.rows,[{channel:'email',status:'pending',attempts:1},{channel:'in_app',status:'sent',attempts:1}]);
  assert.equal(await dispatchEmails(atomic,async()=>{attempts++;},1),false);
  await db.exec("UPDATE notification_deliveries SET next_attempt_at=now() WHERE channel='email'");
  await dispatchEmails(atomic,async()=>{attempts++;throw Object.assign(new Error('mailbox unavailable'),{responseCode:550});},1);
  r=await db.query("SELECT status FROM notification_deliveries WHERE channel='email'");
  assert.equal(r.rows[0].status,'dead');
  assert.equal(attempts,2);
});
test('two qualifying price drops create immediately due jobs for the same user', async t => {
  const { db, atomic } = await fixture(t);
  assert.equal(await enqueueAndDrain(atomic, event), 1);
  const second = { ...event, event_id: '2cb0439a-6257-4dbf-8a27-ea33b243fade',
    old_price: 2500, new_price: 2000 };
  assert.equal(await enqueueAndDrain(atomic, second), 1);
  const { rows } = await db.query(`
    SELECT channel, count(*)::int AS jobs,
      (count(*) FILTER (WHERE next_attempt_at <= clock_timestamp()))::int AS due
    FROM notification_deliveries GROUP BY channel ORDER BY channel
  `);
  assert.deepEqual(rows, [
    { channel: 'email', jobs: 2, due: 2 },
    { channel: 'in_app', jobs: 2, due: 2 },
  ]);
});

test('in-app batch rolls back together and leaves email jobs for individual dispatch', async t => {
  const { db, atomic } = await fixture(t);
  await enqueueAndDrain(atomic, event);
  const second = { ...event, event_id: '2cb0439a-6257-4dbf-8a27-ea33b243fade',
    old_price: 2500, new_price: 2000 };
  await enqueueAndDrain(atomic, second);

  await assert.rejects(atomic(async c => {
    assert.equal((await dispatchInAppBatch(c)).length, 2);
    throw new Error('rollback batch');
  }), /rollback batch/);
  assert.equal((await db.query("SELECT count(*) n FROM notification_deliveries WHERE status='sent'")).rows[0].n, 0);

  assert.equal((await atomic(dispatchInAppBatch)).length, 2);
  assert.deepEqual(await atomic(dispatchInAppBatch), []);
  assert.equal((await db.query("SELECT count(*) n FROM notifications WHERE status='sent'")).rows[0].n, 2);
  assert.equal((await db.query("SELECT count(*) n FROM notification_deliveries WHERE channel='email' AND status='pending'")).rows[0].n, 2);

  await db.exec(`
    CREATE FUNCTION reject_redundant_parent_write() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.status = NEW.status THEN RAISE EXCEPTION 'redundant status update'; END IF;
      RETURN NEW;
    END
    $$;
    CREATE TRIGGER reject_redundant_parent_write BEFORE UPDATE OF status ON notifications
    FOR EACH ROW EXECUTE FUNCTION reject_redundant_parent_write();
  `);
  assert.equal(await dispatchEmails(atomic, async () => {}, 1), true);
  assert.equal((await db.query("SELECT count(*) n FROM notification_deliveries WHERE channel='email' AND status='sent'")).rows[0].n, 1);
});

test('publish sees committed sent rows, and rollback produces no publish', async t => {
  const { dispatchAndPublish } = require('../dist/delivery-publish');
  const { db, atomic } = await fixture(t);
  await enqueueAndDrain(atomic, event);
  const published = [];
  const publish = async deliveries => {
    const { rows } = await db.query("SELECT notification_id FROM notification_deliveries WHERE status='sent'");
    assert.deepEqual(deliveries, [{ userId: user, notificationId: rows[0].notification_id }]);
    published.push(...deliveries);
  };
  await assert.rejects(dispatchAndPublish(fn => atomic(async c => {
    await fn(c);
    throw new Error('commit failed');
  }), publish), /commit failed/);
  assert.equal(published.length, 0);
  await dispatchAndPublish(atomic, publish);
  assert.equal(published.length, 1);
});

test('disabled in-app channel commits cancellation without a push', async t => {
  const { dispatchAndPublish } = require('../dist/delivery-publish');
  const { db, atomic } = await fixture(t);
  await enqueueAndDrain(atomic, event);
  await db.query('UPDATE user_preferences SET channel_in_app=false WHERE user_id=$1', [user]);
  const published = [];
  await dispatchAndPublish(atomic, async deliveries => { published.push(...deliveries); });
  assert.deepEqual(published, []);
  const { rows } = await db.query("SELECT status FROM notification_deliveries WHERE channel='in_app'");
  assert.equal(rows[0].status, 'cancelled');
});

test('fan-out resumes from a committed recipient, including all lists on a page boundary', async t => {
  const { db, atomic } = await fixture(t);
  const ids = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
  for (const id of ids) {
    await db.query("INSERT INTO users VALUES ($1, 'test@load.test', 'en', 'UTC')", [id]);
    await db.query('INSERT INTO user_preferences(user_id) VALUES ($1)', [id]);
    // The second wishlist enables price drops. Both rows must be seen together.
    await db.query(`INSERT INTO wishlist_items(user_id,product_id,added_price,notify_on_drop)
      VALUES ($1,42,3000,false),($1,42,3000,true)`, [id]);
  }
  await atomic(c => enqueueEvent(c, event));
  const next = () => atomic(c => processFanoutPage(c, 1));
  assert.equal((await next()).count, 1);
  await assert.rejects(atomic(async c => {
    await processFanoutPage(c, 1);
    throw new Error('worker crashed');
  }), /worker crashed/);
  const checkpoint = await db.query('SELECT last_user_id,status FROM alert_fanout_jobs');
  assert.deepEqual(checkpoint.rows, [{ last_user_id: ids[0], status: 'pending' }]);
  assert.equal((await db.query('SELECT count(*) n FROM notifications')).rows[0].n, 1);
  assert.equal((await db.query('SELECT count(*) n FROM wishlist_items WHERE last_notified_price IS NOT NULL')).rows[0].n, 1);
  // Replay after admission, then enqueue another event on the same product.
  await atomic(c => enqueueEvent(c, event));
  const second = { ...event, event_id: 'ab20439a-6257-4dbf-8a27-ea33b243fade', old_price: 2500, new_price: 2000 };
  await atomic(c => enqueueEvent(c, second));
  const results = [];
  let page;
  while ((page = await next())) results.push(page);
  assert.deepEqual(results.map(p => p.eventId), [
    event.event_id, event.event_id, event.event_id,
    second.event_id, second.event_id, second.event_id, second.event_id,
  ]);
  assert.equal((await db.query('SELECT count(*) n FROM notifications')).rows[0].n, 6);
  assert.equal((await db.query('SELECT count(*) n FROM notification_deliveries')).rows[0].n, 12);
});

test('expired SMTP lease is reclaimed and a late finalizer cannot overwrite the new owner', async t => {
  const { db, atomic } = await fixture(t);
  await enqueueAndDrain(atomic, event);
  const claim = () => atomic(c => claimEmails(c, 1));
  const [lost] = await claim();
  assert.deepEqual(await claim(), []);
  // A cancelled sibling must leave the parent pending while SMTP is in flight.
  await db.query('UPDATE user_preferences SET channel_in_app=false');
  await atomic(dispatchInAppBatch);
  assert.equal((await db.query('SELECT status FROM notifications')).rows[0].status, 'created');
  await db.query("UPDATE notification_deliveries SET next_attempt_at=now()-interval '1 second' WHERE id=$1", [lost.id]);
  const [current] = await claim();
  assert.equal(current.id, lost.id);
  assert.notEqual(current.lease_token, lost.lease_token);
  assert.equal(await atomic(c => finalizeEmail(c, lost, 'smtp_permanent')), false);
  assert.equal(await atomic(c => finalizeEmail(c, current, 'sent')), true);
  assert.equal(await atomic(c => finalizeEmail(c, current, 'smtp_transient')), false);
  assert.deepEqual((await db.query('SELECT status, attempts, lease_token FROM notification_deliveries WHERE id=$1', [lost.id])).rows,
    [{ status: 'sent', attempts: 1, lease_token: null }]);
  assert.deepEqual((await db.query('SELECT status,in_app_visible_at FROM notifications')).rows,
    [{ status: 'sent', in_app_visible_at: null }]);
});

test('in-app dispatch can commit while SMTP is waiting outside its transaction', async t => {
  const { db, atomic } = await fixture(t);
  await enqueueAndDrain(atomic, event);
  let sending, finish;
  const started = new Promise(resolve => { sending = resolve; });
  const pending = new Promise(resolve => { finish = resolve; });
  let inTransaction = false;
  const observedTx = fn => atomic(async c => {
    inTransaction = true;
    try { return await fn(c); } finally { inTransaction = false; }
  });
  const email = dispatchEmails(observedTx, async () => {
    assert.equal(inTransaction, false);
    sending();
    await pending;
  }, 1);
  await started;
  try {
    const state = await db.query("SELECT status FROM notification_deliveries WHERE channel='email'");
    assert.equal(state.rows[0].status, 'processing');
    assert.equal((await atomic(dispatchInAppBatch)).length, 1);
  } finally { finish(); await email; }
  const first = (await db.query('SELECT in_app_visible_at FROM notifications')).rows[0].in_app_visible_at;
  assert.ok(first);
  await db.query('DELETE FROM notification_deliveries');
  const inbox = await db.query('SELECT in_app_visible_at FROM notifications WHERE user_id=$1 AND in_app_visible_at IS NOT NULL AND read_at IS NULL', [user]);
  assert.deepEqual(inbox.rows, [{ in_app_visible_at: first }]);
});

test('migration restores visibility only for historically sent in-app deliveries', async t => {
  const { db } = await fixture(t, false);
  const keys = ['visible', 'email-only', 'cancelled'];
  for (const key of keys) {
    const { rows } = await db.query("INSERT INTO notifications(user_id, idempotency_key,status) VALUES ($1,$2,'sent') RETURNING id", [user, key]);
    await db.query(`INSERT INTO notification_deliveries(notification_id,channel,status,sent_at)
      VALUES ($1,$2,$3,'2025-01-02T12:00:00Z')`, [rows[0].id, key === 'email-only' ? 'email' : 'in_app',
      key === 'cancelled' ? 'cancelled' : 'sent']);
  }
  await db.exec(scalingMigration);
  await db.query('DELETE FROM notification_deliveries');
  assert.deepEqual((await db.query(`SELECT idempotency_key FROM notifications WHERE in_app_visible_at = '2025-01-02T12:00:00Z'`)).rows,
    [{ idempotency_key: 'visible' }]);
  assert.equal((await db.query('SELECT count(*) n FROM notifications WHERE in_app_visible_at IS NULL')).rows[0].n, 2);
});

test('overlapping products can advance independently before the first job finishes', async t => {
  const { atomic, db } = await fixture(t);
  await db.query('INSERT INTO wishlist_items(user_id,product_id,added_price) VALUES ($1,43,3000)', [user]);
  const other = { ...event, event_id: '38ba439a-6257-4dbf-8a27-ea33b243fade', product_id: 43 };
  await atomic(c => enqueueEvent(c, event));
  await atomic(c => enqueueEvent(c, other));
  assert.deepEqual(await atomic(c => processFanoutPage(c, 1)), { eventId: event.event_id, count: 1 });
  assert.deepEqual(await atomic(c => processFanoutPage(c, 1)), { eventId: other.event_id, count: 1 });
  const { rows } = await db.query('SELECT status, last_user_id FROM alert_fanout_jobs');
  assert.deepEqual(rows, Array(2).fill({ status: 'pending', last_user_id: user }));
});

test('an email-first parent becomes visible only when in-app commits', async t => {
  const { db, atomic } = await fixture(t);
  await enqueueAndDrain(atomic, event);
  await dispatchEmails(atomic, async () => {}, 1);
  const parent = async () => (await db.query('SELECT status,in_app_visible_at FROM notifications')).rows[0];
  assert.deepEqual(await parent(), { status: 'sent', in_app_visible_at: null });
  await assert.rejects(atomic(async c => {
    await dispatchInAppBatch(c);
    throw new Error('rollback');
  }), /rollback/);
  assert.equal((await parent()).in_app_visible_at, null);
  await atomic(dispatchInAppBatch);
  const visible = (await parent()).in_app_visible_at;
  assert.ok(visible);
  await db.query('DELETE FROM notification_deliveries');
  assert.deepEqual(await parent(), { status: 'sent', in_app_visible_at: visible });
});
