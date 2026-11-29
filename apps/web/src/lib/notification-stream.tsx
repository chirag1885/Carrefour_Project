'use client';

import { usePathname } from 'next/navigation';
import { EventSource } from 'eventsource';
import { createContext, useContext, useEffect, useState } from 'react';
import { useSWRConfig } from 'swr';
import { fetchNotificationStream } from './api';
import { useAuth } from './auth';

const Connected = createContext(false);
export const useNotificationStreamConnected = () => useContext(Connected);

export function NotificationStreamProvider({ children }: { children: React.ReactNode }) {
  const userId = useAuth().user?.id;
  const pathname = usePathname();
  const watchWishlistPrices = pathname === '/wishlist';
  const watchStock = pathname === '/cart' || watchWishlistPrices;
  const productId = /^\/products\/([1-9][0-9]{0,17})$/.exec(pathname)?.[1];
  const { mutate } = useSWRConfig();
  const [connectedUser, setConnectedUser] = useState<string | null>(null);

  useEffect(() => {
    if (!userId) return;
    let disposed = false;
    let source: EventSource;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function refresh() {
      if (disposed || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        void mutate('/notifications/unread-count');
        // Only mounted SWR consumers of a feed key will issue a request.
        void mutate(key => typeof key === 'string' && key.startsWith('/notifications?'));
        window.dispatchEvent(new Event('notifications:refresh'));
      }, Math.random() * 1500);
    }
    function visible() {
      if (document.visibilityState === 'visible') refresh();
    }
    function refreshProduct() {
      if (disposed || !productId) return;
      const productKey = `/products/${productId}`;
      void mutate(key => typeof key === 'string' && (
        key === productKey || key.startsWith(`${productKey}/price-history?`) || key.startsWith(`${productKey}/similar?`)
      ));
    }
    function connect() {
      if (disposed) return;
      const url = new URL('/api/notifications/stream', window.location.origin);
      if (watchStock) url.searchParams.set('stock', '1');
      if (watchWishlistPrices) url.searchParams.set('wishlistPrices', '1');
      if (productId) url.searchParams.set('productId', productId);
      source = new EventSource(url, {
        fetch: fetchNotificationStream,
      });
      source.addEventListener('ready', () => {
        if (disposed) return;
        setConnectedUser(userId ?? null);
        if (watchStock) window.dispatchEvent(new Event('stock:refresh'));
        refreshProduct();
        refresh();
      });
      source.addEventListener('stock.changed', (event: MessageEvent<string>) => {
        if (!watchStock || disposed) return;
        try {
          const { productId } = JSON.parse(event.data);
          if (typeof productId === 'string') {
            window.dispatchEvent(new CustomEvent('stock:refresh', { detail: productId }));
          }
        } catch { /* Ignore malformed frames. */ }
      });
      source.addEventListener('price.changed', (event: MessageEvent<string>) => {
        refreshProduct();
        if (disposed || !watchWishlistPrices) return;
        try {
          const { productId: changedId } = JSON.parse(event.data);
          if (typeof changedId === 'string') {
            window.dispatchEvent(new CustomEvent('wishlist:price-refresh', { detail: changedId }));
          }
        } catch { /* Ignore malformed frames. */ }
      });
      source.onmessage = event => {
        try {
          if (JSON.parse(event.data)?.type === 'notification.created') refresh();
        } catch { /* Ignore malformed frames. */ }
      };
      source.onerror = () => {
        if (disposed) return;
        setConnectedUser(null);
        // EventSource automatically retries transient disconnects. A terminal
        // HTTP response closes it; create a fresh stream after a delay.
        if (source.readyState === EventSource.CLOSED) retry = setTimeout(connect, 5000);
      };
    }
    connect();
    window.addEventListener('focus', visible);
    document.addEventListener('visibilitychange', visible);
    return () => {
      disposed = true;
      clearTimeout(timer);
      clearTimeout(retry);
      source.close();
      setConnectedUser(null);
      window.removeEventListener('focus', visible);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [userId, mutate, watchStock, productId, watchWishlistPrices]);

  return <Connected.Provider value={!!userId && connectedUser === userId}>{children}</Connected.Provider>;
}
