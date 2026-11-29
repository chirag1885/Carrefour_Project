'use client';

import Link from 'next/link';
import { useState } from 'react';
import useSWR from 'swr';
import { api, fetcher } from '@/lib/api';
import { useCart, useWishlistMembership } from '@/lib/hooks';
import type { Cart, SimilarProduct } from '@/lib/types';
import { Price } from './Price';
import { ProductImage } from './ProductCard';
import { useToast } from './Toast';

type Props = {
  productId: string;
  storeId: number | null;
} & (
  | { context: 'wishlist'; listId: string; onSaved: () => Promise<void> }
  | { context: 'cart'; onReplaced?: () => void | Promise<void> }
);

export function SimilarProductsSection(props: Props) {
  const { productId, storeId } = props;
  const query = new URLSearchParams({ limit: '4' });
  if (storeId !== null) query.set('storeId', String(storeId));
  const { data, error, mutate } = useSWR<SimilarProduct[]>(`/products/${productId}/similar?${query}`, fetcher);
  const { mutate: updateCart } = useCart();
  const membership = useWishlistMembership(props.context === 'wishlist');
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  async function choose(alternative: SimilarProduct, save: boolean) {
    setBusy(true);
    try {
      if (save && props.context === 'wishlist') {
        await api(`/wishlists/${props.listId}/items`, {
          method: 'POST', body: { productId: alternative.id, storeId },
        });
        await membership.mutate();
        await props.onSaved();
        toast('Saved to this wishlist');
      } else {
        const swap = props.context === 'cart';
        const cart = await api<Cart>(swap ? `/cart/items/${productId}/swap` : '/cart/items', {
          method: 'POST',
          body: swap ? { productId: alternative.id } : { productId: alternative.id, quantity: 1, storeId: storeId ?? undefined },
        });
        await updateCart(cart, { revalidate: false });
        toast(swap ? 'Item replaced in cart' : 'Added to cart');
        if (swap) await props.onReplaced?.();
      }
    } catch (e) {
      toast((e as Error).message);
      void mutate();
      void updateCart();
    } finally {
      setBusy(false);
    }
  }

  if (error) return <button className="mt-3 text-sm text-brand underline" onClick={() => void mutate()}>Retry similar items</button>;
  if (!data) return <p role="status" className="mt-3 text-sm text-gray-500">Finding available alternatives…</p>;
  if (!data.length) return <p className="mt-3 text-sm text-gray-500">No similar items available{storeId === null ? '' : ' at this store'}.</p>;

  return (
    <section aria-label="Similar items" className="mt-4 min-w-0 border-t pt-3">
      <h3 className="mb-2 text-sm font-semibold">Out of stock — similar items available now</h3>
      <ul className="flex snap-x gap-3 overflow-x-auto pb-2">
        {data.map((p) => {
          const saved = props.context === 'wishlist' && membership.entriesFor(p.id).some((entry) => entry.wishlistId === props.listId);
          return (
            <li key={p.id} className="flex w-40 shrink-0 snap-start flex-col gap-2 rounded-lg border p-3">
              <Link href={`/products/${p.slug}`} className="text-sm hover:text-brand">
                <ProductImage src={p.imageUrl} alt="" className="mb-2 h-20 w-full object-contain" />
                <span className="line-clamp-2">{p.name}</span>
              </Link>
              <Price value={p.price} size="sm" />
              <button type="button" disabled={busy} onClick={() => void choose(p, false)}
                className="mt-auto rounded-full bg-brand px-2 py-1.5 text-sm font-medium text-white disabled:opacity-50">
                {props.context === 'cart' ? 'Swap item' : 'Add to cart'}
              </button>
              {props.context === 'wishlist' && (
                <button type="button" disabled={busy || saved} onClick={() => void choose(p, true)}
                  className="rounded-full border px-2 py-1.5 text-sm text-brand disabled:text-gray-500">
                  {saved ? 'Saved to wishlist' : 'Save to wishlist'}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
