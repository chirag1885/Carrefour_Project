import type { Queryable } from '../db/db.service';

/**
 * "Lowest in 90 days" for many products in ONE query (avoids N+1 on wishlist pages).
 * Needs known prices spanning at least 7 UTC calendar dates so brand-new products don't get the badge.
 * Returns a map productId -> badges.
 */
export async function lowestPriceBadges(
  q: Queryable,
  products: { id: string; current_price: string }[],
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (products.length === 0) return out;

  const r = await q.query(
    `WITH bounds AS (
       SELECT date_trunc('day', now(), 'UTC') AS today,
              date_trunc('day', now(), 'UTC') - 89 * interval '24 hours' AS start_at,
              now() AS as_of
     )
     SELECT ids.product_id::text AS product_id,
            LEAST(CASE WHEN changes.first_at IS DISTINCT FROM b.start_at THEN opening.price END, changes.low) AS low,
            opening.price IS NOT NULL OR changes.first_at < b.today - 5 * interval '24 hours' AS covered
       FROM (SELECT DISTINCT unnest($1::bigint[]) AS product_id) ids
       CROSS JOIN bounds b
       LEFT JOIN LATERAL (
         SELECT h.price FROM price_history h
          WHERE h.product_id = ids.product_id AND h.recorded_at < b.start_at
          ORDER BY h.recorded_at DESC, h.event_id DESC LIMIT 1
       ) opening ON true
       CROSS JOIN LATERAL (
         SELECT min(h.price) AS low, min(h.recorded_at) AS first_at
           FROM price_history h
          WHERE h.product_id = ids.product_id
            AND h.recorded_at >= b.start_at AND h.recorded_at <= b.as_of
       ) changes`,
    [products.map((p) => p.id)],
  );
  const stats = new Map<string, { low: string | null; covered: boolean }>(r.rows.map((x) => [x.product_id, x]));
  for (const p of products) {
    const s = stats.get(p.id);
    out.set(p.id, s && s.covered && s.low !== null && Number(p.current_price) <= Number(s.low) ? ['Lowest in 90 days'] : []);
  }
  return out;
}
