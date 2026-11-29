'use client';

import { EventSource } from 'eventsource';
import { createContext, useContext, useEffect, useState } from 'react';
import { useSWRConfig } from 'swr';
import { fetchNotificationStream } from './api';
import { useAuth } from './auth';

const Connected = createContext(false);
export const useNotificationStreamConnected = () => useContext(Connected);

export function NotificationStreamProvider({ children }: { children: React.ReactNode }) {
  const userId = useAuth().user?.id;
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
    function connect() {
      if (disposed) return;
      source = new EventSource(new URL('/api/notifications/stream', window.location.origin), {
        fetch: fetchNotificationStream,
      });
      source.addEventListener('ready', () => {
        if (!disposed) setConnectedUser(userId ?? null);
        refresh();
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
  }, [userId, mutate]);

  return <Connected.Provider value={!!userId && connectedUser === userId}>{children}</Connected.Provider>;
}
