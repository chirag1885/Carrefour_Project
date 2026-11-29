import type { SimilarProductsDto } from './insights.schemas';
import { Injectable } from '@nestjs/common';
import { PRODUCT_COLS, PRODUCT_COLS_JOINED, productRowFromJoin, ProductRow, toProduct } from '../catalogue/product.mapper';
import { notFound } from '../common/errors';
import { DbService } from '../db/db.service';

const ID_RE = /^[1-9][0-9]{0,17}$/;
export const RANGE_DAYS = { '7d': 7, '15d': 15, '30d': 30, '90d': 90 } as const;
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

  /** One price per day for the last N days (max 90 = the retention window). Days without a change carry the last price forward. */
  async priceHistory(id: string, range: PriceRange) {
    const p = await this.requireProduct(id);
    const days = RANGE_DAYS[range];
    const r = await this.db.query<{ day: Date; close: string | null }>(
      `SELECT d AS day,
              (SELECT h.price FROM price_history h
                WHERE h.product_id = $1 AND h.recorded_at < d + interval '1 day'
                ORDER BY h.recorded_at DESC LIMIT 1) AS close
         FROM generate_series(date_trunc('day', now()) - make_interval(days => $2::int - 1),
                              date_trunc('day', now()), interval '1 day') AS d
        ORDER BY d`,
      [p.id, days],
    );
    const points = r.rows.filter((x) => x.close !== null).map((x) => ({ at: x.day.toISOString(), price: Number(x.close) }));
    // the chart must end on the price the shopper sees on the page
    const cur = Number(p.current_price);
    if (points.length > 0 && points[points.length - 1].price !== cur) points[points.length - 1].price = cur;
    return { currency: 'AED', points };
  }
}