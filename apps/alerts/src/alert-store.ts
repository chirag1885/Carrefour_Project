import type { PoolClient } from 'pg';
import { decide, type WishlistItem, type UserPreferences } from './alert-decision';
import { buildNotification } from './alert-message';
import type { Channel, ProductEvent } from './events';

interface Row {
  id: string; user_id: string; target_price: string | null; added_price: string;
  notify_on_drop: boolean; notify_on_restock: boolean; notify_on_low_stock: boolean;
  low_stock_threshold: number; store_id: number | null; last_notified_price: string | null;
  channel_in_app: boolean; channel_email: boolean; min_drop_percent: string;
  delivery_mode: string;
  quiet_until: Date | null; next_digest: Date;
}

// PostgreSQL applies the user's timezone (including DST); overnight quiet hours are supported.
const CANDIDATES = `
WITH recipients AS (
 SELECT DISTINCT w.user_id FROM wishlist_items w
 JOIN user_preferences pref ON pref.user_id=w.user_id
 WHERE w.product_id=$1 AND w.added_at <= $2
   AND ($3::uuid IS NULL OR w.user_id > $3)
 ORDER BY w.user_id LIMIT $4
)
SELECT wi.*, p.channel_in_app,p.channel_email,p.min_drop_percent,
 p.delivery_mode,
 CASE WHEN p.quiet_start IS NULL OR p.quiet_end IS NULL OR p.quiet_start=p.quiet_end THEN NULL
 WHEN p.quiet_start<p.quiet_end AND local.t::time>=p.quiet_start AND local.t::time<p.quiet_end
 THEN (local.t::date+p.quiet_end) AT TIME ZONE u.timezone
 WHEN p.quiet_start>p.quiet_end AND local.t::time>=p.quiet_start
 THEN (local.t::date+1+p.quiet_end) AT TIME ZONE u.timezone
 WHEN p.quiet_start>p.quiet_end AND local.t::time<p.quiet_end
 THEN (local.t::date+p.quiet_end) AT TIME ZONE u.timezone END AS quiet_until,
 (local.t::date + CASE WHEN local.t::time>=make_time(p.digest_hour_local,0,0) THEN 1 ELSE 0 END
 + make_time(p.digest_hour_local,0,0)) AT TIME ZONE u.timezone AS next_digest
FROM recipients r JOIN wishlist_items wi ON wi.user_id=r.user_id
JOIN users u ON u.id=wi.user_id
JOIN user_preferences p ON p.user_id=u.id
CROSS JOIN LATERAL (SELECT statement_timestamp() AT TIME ZONE u.timezone AS t) local
WHERE wi.product_id=$1 AND wi.added_at <= $2
ORDER BY wi.user_id,wi.id
`;

/** The consumer commits its broker offset only after this transaction commits. */
export async function enqueueEvent(c: PoolClient, event: ProductEvent): Promise<void> {
  const receipt = await c.query(
    'INSERT INTO alert_consumed_events(event_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING event_id',
    [event.event_id],
  );
  if (!receipt.rowCount || (event.event_type === 'price.changed' && event.new_price >= event.old_price)) return;
  // Order concurrent admissions for one product before assigning its queue sequence.
  // The lock lives only for enqueue, never while processing the fan-out.
  await c.query('SELECT pg_advisory_xact_lock(-($1::bigint))', [event.product_id]);
  await c.query(`
    INSERT INTO alert_fanout_jobs (event_id, product_id, event_payload) VALUES ($1, $2, $3)
  `, [event.event_id, event.product_id, event]);
}

interface FanoutJob { event_payload: ProductEvent; last_user_id: string | null }

/** Claim and finish exactly one page in the caller's transaction. */
export async function processFanoutPage(c: PoolClient, limit = 500) {
  const { rows: jobs } = await c.query<FanoutJob>(`
    SELECT j.event_payload, j.last_user_id FROM alert_fanout_jobs j
    WHERE j.status = 'pending' AND NOT EXISTS (
      SELECT 1 FROM alert_fanout_jobs older WHERE older.product_id = j.product_id
        AND older.status = 'pending' AND older.sequence_no < j.sequence_no
    )
    ORDER BY j.updated_at, j.sequence_no LIMIT 1 FOR UPDATE OF j SKIP LOCKED
  `);
  if (!jobs.length) return null;
  const { event_payload: event, last_user_id: cursor } = jobs[0];
  const { rows } = await c.query<Row>(CANDIDATES, [event.product_id, event.occurred_at, cursor, limit]);
  const users = new Set(rows.map(row => row.user_id));
  const count = await materializePage(c, event, rows);
  const last = rows.length ? rows[rows.length - 1].user_id : cursor;
  await c.query(`UPDATE alert_fanout_jobs SET last_user_id=$2, status=$3, updated_at=clock_timestamp()
    WHERE event_id=$1`, [event.event_id, last, users.size < limit ? 'done' : 'pending']);
  return { eventId: event.event_id, count };
}

async function materializePage(c: PoolClient, event: ProductEvent, rows: Row[]): Promise<number> {
  if (!rows.length) return 0;
  const clock = (await c.query<{ t: Date }>('SELECT clock_timestamp() AS t')).rows[0].t;
  const lowStockCooldowns = new Set<string>();
  if (event.event_type === 'stock.changed') {
    const history = await c.query<{ user_id: string; store_id: string | null }>(`
      SELECT DISTINCT user_id, payload->>'store_id' AS store_id FROM notifications
      WHERE user_id = ANY($1::uuid[]) AND product_id = $2
        AND type = 'LOW_STOCK' AND (payload->>'store_id' IS NULL OR payload->>'store_id' = $3)
        AND created_at > now() - interval '24 hours'
    `, [rows.map(row => row.user_id), event.product_id, String(event.store_id)]);
    for (const row of history.rows) lowStockCooldowns.add(`${row.user_id}:${row.store_id ?? ''}`);
  }

  const approved = new Map<string, {
    message: ReturnType<typeof buildNotification>;
    wishlistId: string;
    due: Date;
  }>();
  for (const r of rows) {
    const previous = approved.get(r.user_id);
    // An eligible any-store subscription takes precedence when the same event also matches a saved store.
    if (previous && (previous.message.type !== 'STORE_BACK_IN_STOCK' || r.store_id !== null)) continue;
    const channels: Channel[] = [];
    if (r.channel_in_app) channels.push('in_app');
    if (r.channel_email) channels.push('email');
    const item: WishlistItem = {
      targetPrice: r.target_price === null ? null : Number(r.target_price),
      notifyOnDrop: r.notify_on_drop, notifyOnRestock: r.notify_on_restock,
      notifyOnLowStock: r.notify_on_low_stock, lowStockThreshold: r.low_stock_threshold, storeId: r.store_id,
    };
    const prefs: UserPreferences = { channels, minDropPercent: Number(r.min_drop_percent),
      deliveryMode: r.delivery_mode === 'daily_digest' ? 'digest' : 'instant' };
    const d = decide(event,item,prefs,{
      dedupeHit:false, lastNotifiedPrice:r.last_notified_price===null?null:Number(r.last_notified_price),
      lowStockCooldown:lowStockCooldowns.has(`${r.user_id}:${r.store_id ?? ''}`), quietUntil:r.quiet_until, nextDigestAt:r.next_digest,
    },clock);
    if (d.action !== 'send') continue;
    const due = d.deliverAfter ?? clock;
    const message = buildNotification(event,r.user_id,item,{...d,deliverAfter:due},{
      lowestInDays:null,offerLabel:null,addedPrice:Number(r.added_price),
    });
    approved.set(r.user_id, { message, wishlistId: r.id, due });
  }

  if (approved.size === 0) return 0;
  const byKey = new Map([...approved.values()].map(record => [record.message.idempotency_key, record]));
  const parents = [...byKey.values()].map(({ message, due }) => ({
    user_id: message.user_id,
    type: message.type,
    payload: { ...message.payload, occurred_at: event.occurred_at },
    idempotency_key: message.idempotency_key,
    status: due > clock ? 'deferred' : 'created',
    deliver_after: due,
  }));
  const { rows: created } = await c.query<{ id: string; idempotency_key: string }>(`
    INSERT INTO notifications (user_id, type, product_id, payload, idempotency_key, status, deliver_after)
    SELECT user_id, type, $2::bigint, payload, idempotency_key, status, deliver_after
    FROM jsonb_to_recordset($1::jsonb) AS input(
      user_id uuid, type text, payload jsonb, idempotency_key text, status text, deliver_after timestamptz
    )
    ORDER BY user_id
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING id, idempotency_key
  `, [JSON.stringify(parents), event.product_id]);
  if (created.length === 0) return 0;

  const wishlistIds: string[] = [];
  const deliveries = created.flatMap(({ id, idempotency_key }) => {
    const { message, wishlistId, due } = byKey.get(idempotency_key)!;
    wishlistIds.push(wishlistId);
    return message.channels.map(channel => ({
      notification_id: id, channel, next_attempt_at: due,
    }));
  });
  await c.query(`
    INSERT INTO notification_deliveries (notification_id, channel, next_attempt_at)
    SELECT notification_id, channel, next_attempt_at
    FROM jsonb_to_recordset($1::jsonb) AS input(
      notification_id uuid, channel text, next_attempt_at timestamptz
    )
  `, [JSON.stringify(deliveries)]);

  if (event.event_type === 'price.changed') {
    await c.query(`
      UPDATE wishlist_items SET last_notified_price = $1, last_notified_at = now()
      WHERE id = ANY($2::bigint[])
    `, [event.new_price, wishlistIds]);
  }
  return created.length;
}
