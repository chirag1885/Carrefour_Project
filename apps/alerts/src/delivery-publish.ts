import type { PoolClient } from 'pg';
import { dispatchInAppBatch, type SentDelivery } from './delivery-store';

export async function dispatchAndPublish(
  tx: (dispatch: (client: PoolClient) => Promise<SentDelivery[]>) => Promise<SentDelivery[]>,
  publish: (deliveries: SentDelivery[]) => Promise<void>,
): Promise<boolean> {
  const sentDeliveries = await tx(dispatchInAppBatch);
  if (sentDeliveries.length === 0) return false;
  try {
    await publish(sentDeliveries);
  } catch {
    console.warn(JSON.stringify({ event: 'notification_publish_failed', count: sentDeliveries.length }));
  }
  return true;
}
