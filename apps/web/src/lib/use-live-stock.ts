'use client';

import { useEffect, useEffectEvent } from 'react';
import { useNotificationStreamConnected } from './notification-stream';

type Line = { product: { id: string } };

export function useLiveStock(
  lines: Line[] | undefined,
  revalidate: () => Promise<unknown>,
  priceChanges: 'off' | 'listed' | 'all' = 'off',
) {
  const connected = useNotificationStreamConnected();
  const matches = useEffectEvent((id?: string) =>
    id === undefined || lines === undefined || lines.some(line => line.product.id === id));
  const refresh = useEffectEvent(() => revalidate());

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let dirty = false;
    let disposed = false;

    async function flush() {
      timer = undefined;
      if (disposed || !dirty || document.visibilityState !== 'visible') return;
      dirty = false;
      running = true;
      try {
        await refresh();
      } catch { /* SWR exposes the request error and the next refresh can retry. */ }
      finally {
        running = false;
        if (dirty && !disposed) schedule();
      }
    }

    function schedule() {
      dirty = true;
      if (!running && timer === undefined && document.visibilityState === 'visible') {
        timer = setTimeout(flush, 75);
      }
    }
    function changed(event: Event) {
      if (matches((event as CustomEvent<string>).detail)) schedule();
    }
    function priceChanged(event: Event) {
      if (priceChanges === 'all') schedule();
      else changed(event);
    }
    window.addEventListener('stock:refresh', changed);
    if (priceChanges !== 'off') window.addEventListener('wishlist:price-refresh', priceChanged);
    document.addEventListener('visibilitychange', schedule);
    // Pub/Sub is best-effort. Reconcile missed messages and shorten the interval when offline.
    if (connected) schedule();
    const fallback = setInterval(schedule, connected ? 90000 : 5000);
    return () => {
      disposed = true;
      clearTimeout(timer);
      clearInterval(fallback);
      window.removeEventListener('stock:refresh', changed);
      window.removeEventListener('wishlist:price-refresh', priceChanged);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [connected, priceChanges]);
}
