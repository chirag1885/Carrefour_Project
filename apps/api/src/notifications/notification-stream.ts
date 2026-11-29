import type { Request, Response } from 'express';
import type Redis from 'ioredis';
import { STOCK_UPDATES_CHANNEL } from '../redis/stock-updates';
import { priceUpdatesChannel } from '../redis/price-updates';

export async function streamNotifications(redis: Redis, userId: string, req: Request, res: Response) {
  const channel = 'user:' + userId;
  const includeStock = req.query.stock === '1';
  const productId = req.query.productId;
  const wishlistPricePattern = req.query.wishlistPrices === '1' ? priceUpdatesChannel('*') : null;
  const priceChannel = !wishlistPricePattern && typeof productId === 'string' && /^[1-9][0-9]{0,17}$/.test(productId)
    ? priceUpdatesChannel(productId) : null;
  const channels = [channel];
  if (includeStock) channels.push(STOCK_UPDATES_CHANNEL);
  if (priceChannel) channels.push(priceChannel);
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
      const unsubscribing = [subscriber.unsubscribe(...channels)];
      if (wishlistPricePattern) unsubscribing.push(subscriber.punsubscribe(wishlistPricePattern));
      void Promise.allSettled(unsubscribing).finally(() => subscriber.disconnect());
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
    if (includeStock && topic === STOCK_UPDATES_CHANNEL && /^[1-9][0-9]{0,17}$/.test(message)) {
      write('event: stock.changed\ndata: ' + JSON.stringify({ productId: message }) + '\n\n');
      return;
    }
    if (priceChannel && topic === priceChannel && message === productId) {
      write('event: price.changed\ndata: ' + JSON.stringify({ productId }) + '\n\n');
      return;
    }
    if (topic !== channel) return;
    try {
      const event = JSON.parse(message);
      if (event?.type === 'notification.created' && typeof event.notificationId === 'string') {
        write('data: ' + JSON.stringify({ type: event.type, notificationId: event.notificationId }) + '\n\n');
      }
    } catch { /* Ignore malformed messages. */ }
  });
  if (wishlistPricePattern) {
    subscriber.on('pmessage', (pattern, topic, message) => {
      if (pattern === wishlistPricePattern && /^[1-9][0-9]{0,17}$/.test(message) && topic === priceUpdatesChannel(message)) {
        write('event: price.changed\ndata: ' + JSON.stringify({ productId: message }) + '\n\n');
      }
    });
  }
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
    await subscriber.subscribe(...channels);
    if (!closed && wishlistPricePattern) await subscriber.psubscribe(wishlistPricePattern);
    if (closed) return;
    write('event: ready\ndata: {}\n\n');
    if (!closed) heartbeat = setInterval(() => write(': keepalive\n\n'), 25000);
  } catch { close(); }
}
