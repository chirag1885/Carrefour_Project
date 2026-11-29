import type { PoolClient } from 'pg';

export interface Delivery {
  id: string; notification_id: string; channel: 'in_app'|'email';
  attempts: number; type: string; payload: Record<string,unknown>;
  email: string; locale: string; channel_email: boolean; channel_in_app: boolean;
}
export type SendEmail = (job: Delivery) => Promise<void>;
export const RETRY_SECONDS = [60,300,1800,1800,1800];
export interface LeasedEmail extends Delivery { lease_token: string }
type Transaction = <T>(fn: (c: PoolClient) => Promise<T>) => Promise<T>;

export async function claimEmails(c: PoolClient, limit: number): Promise<LeasedEmail[]> {
  const { rows } = await c.query<LeasedEmail>(`
    WITH ready AS (
      SELECT d.id, n.type, n.payload, u.email, u.locale, p.channel_email, p.channel_in_app
      FROM notification_deliveries d JOIN notifications n ON n.id = d.notification_id
      JOIN users u ON u.id = n.user_id JOIN user_preferences p ON p.user_id = n.user_id
      WHERE d.channel = 'email' AND d.status IN ('pending', 'processing') AND d.next_attempt_at <= now()
      ORDER BY d.next_attempt_at, d.id LIMIT $1 FOR UPDATE OF d SKIP LOCKED
    )
    UPDATE notification_deliveries d SET status = 'processing', lease_token = gen_random_uuid(),
      next_attempt_at = now() + interval '2 minutes'
    FROM ready WHERE d.id = ready.id
    RETURNING d.id, d.notification_id, d.channel, d.attempts, d.lease_token,
      ready.type, ready.payload, ready.email, ready.locale, ready.channel_email, ready.channel_in_app
  `, [limit]);
  return rows;
}

type EmailOutcome = 'sent' | 'smtp_permanent' | 'smtp_transient' | 'channel_disabled';

export async function finalizeEmail(c: PoolClient, job: LeasedEmail, outcome: EmailOutcome) {
  // Take the parent lock before recomputing sibling states. No SMTP operation holds this lock.
  await c.query('SELECT id FROM notifications WHERE id = $1 FOR UPDATE', [job.notification_id]);
  let status = 'sent';
  let delay = 0;
  if (outcome === 'channel_disabled') status = 'cancelled';
  else if (outcome !== 'sent') {
    status = outcome === 'smtp_permanent' || job.attempts >= RETRY_SECONDS.length ? 'dead' : 'pending';
    if (status === 'pending') delay = RETRY_SECONDS[job.attempts];
  }
  const result = await c.query(`
    UPDATE notification_deliveries SET status=$3, attempts=attempts+1, lease_token=NULL,
      last_error=$4, next_attempt_at=now()+make_interval(secs=>$5),
      sent_at=CASE WHEN $3='sent' THEN now() ELSE NULL END
    WHERE id=$1 AND lease_token=$2 AND status='processing' RETURNING id
  `, [job.id, job.lease_token, status, outcome === 'sent' ? null : outcome, delay]);
  if (!result.rowCount) return false; // Reclaimed or already finalized by another worker.
  await refreshParentStatuses(c, [job.notification_id]);
  return true;
}

export async function dispatchEmails(tx: Transaction, send: SendEmail, concurrency: number) {
  // Claim only as many leases as can begin sending immediately.
  const jobs = await tx(c => claimEmails(c, concurrency));
  const results = await Promise.allSettled(jobs.map(async job => {
    let outcome: EmailOutcome = 'channel_disabled';
    if (job.channel_email) {
      try {
        await send(job);
        outcome = 'sent';
      } catch (e) {
        const code = Number((e as { responseCode?: number })?.responseCode);
        outcome = code >= 500 && code < 600 ? 'smtp_permanent' : 'smtp_transient';
      }
    }
    await tx(c => finalizeEmail(c, job, outcome));
  }));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  return jobs.length > 0;
}

async function refreshParentStatuses(c: PoolClient, ids: string[], visibleIds: string[] = []): Promise<void> {
  await c.query(`
    WITH desired AS (
      SELECT n.id,
        CASE WHEN n.id = ANY($2::uuid[]) THEN COALESCE(n.in_app_visible_at, now())
          ELSE n.in_app_visible_at END AS visible_at,
        CASE
          WHEN n.status = 'sent' OR EXISTS (SELECT 1 FROM notification_deliveries d
            WHERE d.notification_id = n.id AND d.status = 'sent') THEN 'sent'
          WHEN EXISTS (SELECT 1 FROM notification_deliveries d
            WHERE d.notification_id = n.id AND d.status IN ('pending', 'processing')) THEN n.status
          ELSE 'failed'
        END AS status
      FROM notifications n WHERE n.id = ANY($1::uuid[])
    )
    UPDATE notifications n SET status = desired.status, in_app_visible_at = desired.visible_at
    FROM desired WHERE n.id = desired.id AND (n.status, n.in_app_visible_at)
      IS DISTINCT FROM (desired.status, desired.visible_at)
  `, [ids, visibleIds]);
}

export interface SentDelivery { userId: string; notificationId: string }

export async function dispatchInAppBatch(c: PoolClient): Promise<SentDelivery[]> {
  // Claim both rows without waiting. The parent lock serializes sibling channel updates.
  const { rows } = await c.query<{ notification_id: string; user_id: string; status: string }>(`
    WITH ready AS (
      SELECT d.id, n.user_id, p.channel_in_app AS enabled
      FROM notification_deliveries d
      JOIN notifications n ON n.id = d.notification_id
      JOIN user_preferences p ON p.user_id = n.user_id
      WHERE d.status = 'pending' AND d.channel = 'in_app' AND d.next_attempt_at <= now()
      ORDER BY d.next_attempt_at, d.id
      LIMIT 100 FOR UPDATE OF n, d SKIP LOCKED
    )
    UPDATE notification_deliveries d SET
      status = CASE WHEN ready.enabled THEN 'sent' ELSE 'cancelled' END,
      attempts = d.attempts + 1,
      last_error = CASE WHEN ready.enabled THEN NULL ELSE 'channel_disabled' END,
      next_attempt_at = now(),
      sent_at = CASE WHEN ready.enabled THEN now() ELSE NULL END
    FROM ready WHERE d.id = ready.id
    RETURNING d.notification_id, ready.user_id, d.status
  `);
  const sent = rows.filter(row => row.status === 'sent');
  if (rows.length) await refreshParentStatuses(c, rows.map(row => row.notification_id), sent.map(row => row.notification_id));
  return sent
    .map(row => ({ userId: row.user_id, notificationId: row.notification_id }));
}
