import type { SimilarProductsDto } from './insights.schemas';
import { Injectable } from '@nestjs/common';
import { PRODUCT_COLS, PRODUCT_COLS_JOINED, productRowFromJoin, ProductRow, toProduct } from '../catalogue/product.mapper';
import { notFound } from '../common/errors';
import { DbService } from '../db/db.service';

const ID_RE = /^[1-9][0-9]{0,17}$/;
export const RANGE_DAYS = { '7d': 7, '15d': 15, '30d': 30, '90d': 90, '1y': 365 } as const;
export type PriceRange = keyof typeof RANGE_DAYS;

@Injectable()
export class InsightsService {
  constructor(private readonly db: DbService) {}

  private async requireProduct(id: string): Promise<ProductRow> {
    if (!ID_RE.test(id)) throw notFound('PRODUCT_NOT_FOUND', 'Product not found');
    const r = await this.db.query<ProductRow>(`SELECT ${PRODUCT_COLS} FROM products WHERE id = $1 AND is_active`, [id]);
    if (!r.rows[0]) throw notFound('PRODUCT_NOT_FOUND', 'Product not found');
    return r.rows[0];
  }

  async similar(id: string, { storeId, limit }: SimilarProductsDto) {
    const source = await this.requireProduct(id);
    const r = await this.db.query(
      `SELECT ${PRODUCT_COLS_JOINED},
              CASE WHEN $3::int IS NULL THEN p.total_stock ELSE i.qty END AS available_qty
         FROM products p
         LEFT JOIN inventory i ON i.product_id = p.id AND i.store_id = $3
        WHERE p.is_active AND p.id <> $1 AND p.category = $2
          AND CASE WHEN $3::int IS NULL THEN p.total_stock ELSE i.qty END > 0
        ORDER BY (p.subcategory IS NOT DISTINCT FROM $4::text) DESC,
                 (p.brand = $5::text) DESC NULLS LAST,
                 (p.current_price BETWEEN $6::numeric * 0.70 AND $6::numeric * 1.30) DESC,
                 similarity(p.name_en, $7) DESC, abs(p.current_price - $6::numeric), p.id
        LIMIT $8`,
      [id, source.category, storeId ?? null, source.subcategory, source.brand, source.current_price, source.name_en, limit],
    );
    return r.rows.map((row) => {
      const product = toProduct(productRowFromJoin(row));
      // Product details use the numeric ID as their URL segment.
      return { ...product, name: product.nameEn, slug: product.id, price: product.currentPrice,
        availableQty: row.available_qty as number, storeId: storeId ?? null };
    });
  }

  async priceHistory(id: string, range: PriceRange) {
    const product = await this.requireProduct(id);
    const r = await this.db.query<{ day: Date; close: string | null; low: string | null; high: string | null; opening_price: string | null }>(
      `WITH bounds AS (
         SELECT date_trunc('day', now(), 'UTC') AS today, now() AS as_of
       ), date_window AS (
         SELECT today, today - (($2::int - 1) * interval '24 hours') AS start_at, as_of FROM bounds
       ), opening AS (
         SELECT h.price FROM price_history h CROSS JOIN date_window w
          WHERE h.product_id = $1 AND h.recorded_at < w.start_at
          ORDER BY h.recorded_at DESC, h.event_id DESC LIMIT 1
       ), daily AS (
         SELECT d.day, d.close_price AS close, d.min_price AS low, d.max_price AS high
           FROM price_daily d CROSS JOIN date_window w
          WHERE d.product_id = $1 AND d.day >= w.start_at AND d.day < w.today
         UNION ALL
         -- Today's raw records give the committed close and extrema even if the rollup is stale.
         SELECT w.today AS day,
                (array_agg(h.price ORDER BY h.recorded_at DESC, h.event_id DESC))[1] AS close,
                min(h.price) AS low, max(h.price) AS high
           FROM price_history h CROSS JOIN date_window w
          WHERE h.product_id = $1 AND h.recorded_at >= w.today AND h.recorded_at <= w.as_of
          GROUP BY w.today
       )
       SELECT days.day, daily.close, daily.low, daily.high,
              (SELECT price FROM opening) AS opening_price
         FROM date_window w
         CROSS JOIN LATERAL generate_series(w.start_at, w.today, interval '24 hours') AS days(day)
         LEFT JOIN daily ON daily.day = days.day
        ORDER BY days.day`,
      [product.id, RANGE_DAYS[range]],
    );
    let carried = r.rows[0]?.opening_price ?? null;
    const points = r.rows.map(row => {
      carried = row.close ?? carried;
      return {
        at: row.day.toISOString(),
        price: carried === null ? null : Number(carried),
        ...(row.low === null ? {} : { minPrice: Number(row.low), maxPrice: Number(row.high) }),
      };
    });
    return { currency: product.currency.trim(), points };
  }
}
