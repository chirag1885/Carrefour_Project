import { Injectable } from '@nestjs/common';
import { AppError, badRequest, notFound } from '../common/errors';
import { money } from '../common/money';
import { PRODUCT_COLS_JOINED, productRowFromJoin, toProduct } from '../catalogue/product.mapper';
import { DbService, Queryable } from '../db/db.service';
import type { AddCartItemDto, UpdateCartItemDto } from './cart.schemas';

const BIGID_RE = /^[1-9][0-9]{0,17}$/;

// The saved home store is the cart's delivery store. A missing inventory row means zero there.
const STORE_STOCK_JOIN = `JOIN users u ON u.id = $2
  LEFT JOIN inventory i ON i.product_id = p.id AND i.store_id = u.home_store_id`;
const AVAILABLE = `CASE WHEN NOT p.is_active THEN 0 WHEN u.home_store_id IS NULL THEN p.total_stock ELSE COALESCE(i.qty, 0) END`;

@Injectable()
export class CartService {
  constructor(private readonly db: DbService) {}

  /** Every user has at most one active cart (partial unique index). Created lazily. */
  async ensureCart(q: Queryable, userId: string, lock = false): Promise<string> {
    await q.query(`INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT (user_id) WHERE status = 'active' DO NOTHING`, [userId]);
    const r = await q.query(`SELECT id FROM carts WHERE user_id = $1 AND status = 'active' ${lock ? 'FOR UPDATE' : ''}`, [userId]);
    if (!r.rows[0]) throw new AppError(409, 'CART_CHANGED', 'Cart changed during checkout. Refresh and try again.');
    return r.rows[0].id as string;
  }

  /** The contract's Cart. Subtotal uses today's product price (priceAtAdd is kept for "price changed since you added it"). */
  async getCart(q: Queryable, userId: string) {
    const cartId = await this.ensureCart(q, userId);
    const r = await q.query(
      `SELECT ci.qty, ci.price_at_add, ci.source, ci.source_notification_id, u.home_store_id, ${AVAILABLE} AS available_qty, ${PRODUCT_COLS_JOINED}
         FROM cart_items ci JOIN products p ON p.id = ci.product_id ${STORE_STOCK_JOIN}
        WHERE ci.cart_id = $1
        ORDER BY ci.added_at, ci.product_id`,
      [cartId, userId],
    );
    let subtotalCents = 0;
    const items = r.rows.map((row) => {
      const product = toProduct(productRowFromJoin(row));
      subtotalCents += Math.round(product.currentPrice * 100) * row.qty;
      return {
        product,
        storeId: row.home_store_id as number | null,
        availableQty: row.available_qty as number,
        quantity: row.qty as number,
        priceAtAdd: money(row.price_at_add) as number,
        source: row.source as string,
        sourceNotificationId: (row.source_notification_id as string | null) ?? null,
      };
    });
    return { id: cartId, status: 'active', items, currency: 'AED', subtotal: subtotalCents / 100 };
  }

  getMyCart(userId: string) {
    return this.getCart(this.db, userId);
  }

  async addItem(userId: string, dto: AddCartItemDto) {
    return this.db.tx(async (c) => {
      const cartId = await this.ensureCart(c, userId, true);
      const p = await c.query(
        `SELECT p.is_active, LEAST(${AVAILABLE}, CASE WHEN $3::int IS NULL THEN p.total_stock ELSE COALESCE(selected.qty, 0) END) AS available
           FROM products p ${STORE_STOCK_JOIN}
           LEFT JOIN inventory selected ON selected.product_id = p.id AND selected.store_id = $3
          WHERE p.id = $1`, [dto.productId, userId, dto.storeId ?? null],
      );
      const product = p.rows[0];
      if (!product || !product.is_active) throw notFound('PRODUCT_NOT_FOUND', 'Product not found');
      if (product.available <= 0) throw new AppError(409, 'OUT_OF_STOCK', 'This product is out of stock');

      const existing = await c.query('SELECT qty FROM cart_items WHERE cart_id = $1 AND product_id = $2 FOR UPDATE', [cartId, dto.productId]);
      const newQty = (existing.rows[0]?.qty ?? 0) + dto.quantity;
      if (newQty > product.available) {
        throw new AppError(409, 'INSUFFICIENT_STOCK', `Only ${product.available} available`, { available: product.available });
      }

      await c.query(
        `INSERT INTO cart_items (cart_id, product_id, qty, price_at_add, source)
         SELECT $1, id, $3, current_price, 'direct' FROM products WHERE id = $2
         ON CONFLICT (cart_id, product_id) DO UPDATE SET qty = EXCLUDED.qty`,
        [cartId, dto.productId, newQty],
      );
      await c.query('UPDATE carts SET updated_at = now() WHERE id = $1', [cartId]);
      return this.getCart(c, userId);
    });
  }

  async swapItem(userId: string, original: string, replacement: string) {
    if (!BIGID_RE.test(original)) throw notFound('CART_ITEM_NOT_FOUND', 'Item not in cart');
    if (original === replacement) throw badRequest('INVALID_SWAP', 'Choose a different product');
    return this.db.tx(async (c) => {
      const cartId = await this.ensureCart(c, userId, true);
      const lines = await c.query(
        `SELECT p.id, p.category, p.current_price, ${AVAILABLE} AS available, COALESCE(ci.qty, 0) AS qty
           FROM products p ${STORE_STOCK_JOIN}
           LEFT JOIN cart_items ci ON ci.product_id = p.id AND ci.cart_id = $1
          WHERE p.id IN ($3, $4)`, [cartId, userId, original, replacement],
      );
      const from = lines.rows.find((row) => row.id === original);
      const to = lines.rows.find((row) => row.id === replacement);
      if (!from?.qty) throw notFound('CART_ITEM_NOT_FOUND', 'Original item is no longer in your cart');
      if (from.available > 0) throw new AppError(409, 'ITEM_AVAILABLE', 'Original item is back in stock');
      if (!to || from.category !== to.category) throw badRequest('INVALID_SWAP', 'Choose an item in the same category');
      if (to.available < from.qty + to.qty) throw new AppError(409, 'INSUFFICIENT_STOCK', 'Too few units available to replace this line');
      await c.query(
        `INSERT INTO cart_items (cart_id, product_id, qty, price_at_add, source)
         VALUES ($1, $2, $3, $4, 'direct')
         ON CONFLICT (cart_id, product_id) DO UPDATE SET qty = cart_items.qty + EXCLUDED.qty`,
        [cartId, replacement, from.qty, to.current_price],
      );
      await c.query('DELETE FROM cart_items WHERE cart_id = $1 AND product_id = $2', [cartId, original]);
      await c.query('UPDATE carts SET updated_at = now() WHERE id = $1', [cartId]);
      return this.getCart(c, userId);
    });
  }

  /** Sets the quantity of a line already in the cart. Lowering is always allowed; raising is checked against stock. */
  async setQuantity(userId: string, productId: string, dto: UpdateCartItemDto) {
    if (!BIGID_RE.test(productId)) throw notFound('CART_ITEM_NOT_FOUND', 'Item not in cart');
    return this.db.tx(async (c) => {
      const cartId = await this.ensureCart(c, userId, true);
      const line = await c.query('SELECT qty FROM cart_items WHERE cart_id = $1 AND product_id = $2 FOR UPDATE', [cartId, productId]);
      if (!line.rows[0]) throw notFound('CART_ITEM_NOT_FOUND', 'Item not in cart');

      if (dto.quantity > line.rows[0].qty) {
        const p = await c.query(`SELECT p.is_active, ${AVAILABLE} AS available FROM products p ${STORE_STOCK_JOIN} WHERE p.id = $1`, [productId, userId]);
        const product = p.rows[0];
        if (!product || !product.is_active || product.available <= 0) throw new AppError(409, 'OUT_OF_STOCK', 'This product is out of stock');
        if (dto.quantity > product.available) {
          throw new AppError(409, 'INSUFFICIENT_STOCK', `Only ${product.available} available`, { available: product.available });
        }
      }
      await c.query('UPDATE cart_items SET qty = $3 WHERE cart_id = $1 AND product_id = $2', [cartId, productId, dto.quantity]);
      await c.query('UPDATE carts SET updated_at = now() WHERE id = $1', [cartId]);
      return this.getCart(c, userId);
    });
  }
    /** Demo checkout: converts the active cart and records PURCHASE_MOCK events (with alert attribution). No payment, stock untouched. */
  async checkout(userId: string) {
    return this.db.tx(async (c) => {
      const cart = await c.query(`SELECT id FROM carts WHERE user_id = $1 AND status = 'active' FOR UPDATE`, [userId]);
      if (!cart.rows[0]) throw new AppError(409, 'EMPTY_CART', 'Your cart is empty');
      const cartId = cart.rows[0].id as string;

      const lines = await c.query(
        `SELECT ci.product_id, ci.qty, ci.source_notification_id, p.current_price, ${AVAILABLE} AS available, p.name_en
           FROM cart_items ci JOIN products p ON p.id = ci.product_id ${STORE_STOCK_JOIN}
          WHERE ci.cart_id = $1
          FOR UPDATE OF ci`,
        [cartId, userId],
      );
      if (lines.rows.length === 0) throw new AppError(409, 'EMPTY_CART', 'Your cart is empty');

      const unavailable = lines.rows.filter((l) => l.available < l.qty);
      if (unavailable.length > 0) {
        throw new AppError(409, 'ITEMS_UNAVAILABLE', 'Some items are no longer available in the quantity you chose', {
          items: unavailable.map((l) => l.name_en),
        });
      }

      let totalCents = 0;
      for (const l of lines.rows) {
        const lineCents = Math.round(Number(l.current_price) * 100) * l.qty;
        totalCents += lineCents;
        await c.query(
          `INSERT INTO analytics_events (event_type, user_id, product_id, notification_id, amount)
           VALUES ('PURCHASE_MOCK', $1, $2, $3, $4)`,
          [userId, l.product_id, l.source_notification_id, lineCents / 100],
        );
      }
      await c.query(`UPDATE carts SET status = 'converted', updated_at = now() WHERE id = $1`, [cartId]);

      return {
        orderId: cartId,
        total: totalCents / 100,
        currency: 'AED',
        items: lines.rows.map((l) => ({
          productId: String(l.product_id),
          name: l.name_en as string,
          quantity: l.qty as number,
          unitPrice: Number(l.current_price),
        })),
      };
    });
  }
  async removeItem(userId: string, productId: string) {
    if (!BIGID_RE.test(productId)) throw notFound('CART_ITEM_NOT_FOUND', 'Item not in cart');
    return this.db.tx(async (c) => {
      const cartId = await this.ensureCart(c, userId, true);
      const del = await c.query('DELETE FROM cart_items WHERE cart_id = $1 AND product_id = $2', [cartId, productId]);
      if (del.rowCount === 0) throw notFound('CART_ITEM_NOT_FOUND', 'Item not in cart');
      await c.query('UPDATE carts SET updated_at = now() WHERE id = $1', [cartId]);
      return this.getCart(c, userId);
    });
  }
}