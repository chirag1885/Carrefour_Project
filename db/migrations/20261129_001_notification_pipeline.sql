CREATE TABLE alert_fanout_jobs (
    event_id UUID PRIMARY KEY REFERENCES alert_consumed_events (event_id),
    product_id BIGINT NOT NULL,
    sequence_no BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
    event_payload JSONB NOT NULL,
    last_user_id UUID,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done')),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_fanout_product_queue
ON alert_fanout_jobs (product_id, sequence_no)
WHERE status = 'pending';

CREATE INDEX idx_fanout_ready
ON alert_fanout_jobs (updated_at, sequence_no)
WHERE status = 'pending';

CREATE INDEX idx_wishlist_product_user
ON wishlist_items (product_id, user_id, id);

ALTER TABLE notification_deliveries ADD COLUMN lease_token UUID;

CREATE INDEX idx_email_claim
ON notification_deliveries (next_attempt_at, id)
WHERE channel = 'email' AND status IN ('pending', 'processing');

CREATE INDEX idx_in_app_claim
ON notification_deliveries (next_attempt_at, id)
WHERE channel = 'in_app' AND status = 'pending';

ALTER TABLE notifications ADD COLUMN in_app_visible_at TIMESTAMPTZ;

UPDATE notifications AS n
SET in_app_visible_at = coalesce(d.sent_at, n.created_at)
FROM notification_deliveries AS d
WHERE d.notification_id = n.id AND d.channel = 'in_app' AND d.status = 'sent';

CREATE INDEX idx_inbox_visible
ON notifications (user_id, in_app_visible_at DESC, id DESC)
WHERE in_app_visible_at IS NOT NULL;
