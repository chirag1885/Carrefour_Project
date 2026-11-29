import type { Request, Response } from 'express';
import type Redis from 'ioredis';

export async function streamNotifications(redis: Redis, userId: string, req: Request, res: Response) {
  const channel = 'user:' + userId;
  const subscriber = redis.duplicate({ lazyConnect: true, commandTimeout: 2000, retryStrategy: () => null });
  let closed = false;
  let heartbeat: NodeJS.Timeout;
  const expiry = setTimeout(close, Math.max(0, (req.accessExpiresAt ?? 0) - Date.now()));

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(expiry);
    if (subscriber.status === 'ready') {
      void subscriber.unsubscribe(channel).catch(() => undefined).finally(() => subscriber.disconnect());
    } else {
      subscriber.disconnect();
    }
    res.end();
  }
  function write(frame: string) {
    if (!closed && !res.write(frame)) close();
  }

  req.once('close', close);
  res.once('close', close);
  subscriber.once('end', close);
  subscriber.on('error', close);
  subscriber.on('message', (topic, message) => {
    if (topic !== channel) return;
    try {
      const event = JSON.parse(message);
      if (event?.type === 'notification.created' && typeof event.notificationId === 'string') {
        write('data: ' + JSON.stringify({ type: event.type, notificationId: event.notificationId }) + '\n\n');
      }
    } catch { /* Ignore malformed messages. */ }
  });
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  try {
    await subscriber.connect();
    if (closed) return;
    await subscriber.subscribe(channel);
    if (closed) return;
    write('event: ready\ndata: {}\n\n');
    if (!closed) heartbeat = setInterval(() => write(': keepalive\n\n'), 25000);
  } catch { close(); }
}
