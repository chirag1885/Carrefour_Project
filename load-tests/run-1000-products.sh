#!/usr/bin/env bash
set -euo pipefail

PRODUCTS="${PRODUCTS:-1}"
USERS="${USERS:-100}"
VUS="${VUS:-1}"
PRODUCT_ID="${PRODUCT_ID:-}"
RUN_TAG="fanout-$(date -u +%Y%m%d%H%M%S)-$$"

command -v k6 >/dev/null || {
  echo "Install k6 first: brew install k6" >&2
  exit 1
}

if ! [[ "$PRODUCTS" =~ ^[1-9][0-9]{0,3}$ ]] || (( PRODUCTS > 1000 )); then
  echo "PRODUCTS must be between 1 and 1000." >&2
  exit 1
fi

if ! [[ "$USERS" =~ ^[1-9][0-9]{0,3}$ ]] || (( USERS > 1000 )); then
  echo "USERS must be between 1 and 1000." >&2
  exit 1
fi

if ! [[ "$VUS" =~ ^[1-9][0-9]{0,3}$ ]] || (( VUS > PRODUCTS )); then
  echo "VUS must be between 1 and PRODUCTS." >&2
  exit 1
fi

if [[ -n "$PRODUCT_ID" ]] &&
   { ! [[ "$PRODUCT_ID" =~ ^[1-9][0-9]{0,17}$ ]] || (( PRODUCTS != 1 )); }; then
  echo "PRODUCT_ID must be a positive product ID and requires PRODUCTS=1." >&2
  exit 1
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

read -r -s -p "Local admin password: " ADMIN_PASSWORD
printf '\n'

db() {
  docker compose exec -T postgres sh -c \
    'exec psql -X -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"' \
    sh "$@"
}

EXPECTED_PER_CHANNEL=$((PRODUCTS * USERS))

echo "Test run: $RUN_TAG"
echo "Expected notifications: $EXPECTED_PER_CHANNEL"
echo "Expected jobs: $EXPECTED_PER_CHANNEL in-app + $EXPECTED_PER_CHANNEL email"

db -v run_tag="$RUN_TAG" \
   -v product_count="$PRODUCTS" \
   -v user_count="$USERS" \
   -v product_id="$PRODUCT_ID" \
   > "$TMP_DIR/products.json" <<'SQL'
BEGIN;

CREATE TEMP TABLE test_products ON COMMIT DROP AS
SELECT id,
       current_price AS old_price,
       round(current_price * 0.80, 2) AS new_price
FROM products
WHERE source = 'synthetic'
  AND is_active
  AND current_price >= 0.05
  AND (NULLIF(:'product_id', '') IS NULL
       OR id = NULLIF(:'product_id', '')::bigint)
ORDER BY id
LIMIT :product_count;

SELECT COUNT(*) = :product_count AS enough_products
FROM test_products
\gset

\if :enough_products
\else
  \warn Not enough matching active synthetic products for this run.
  ROLLBACK;
  \quit
\endif

SELECT EXISTS (
    SELECT 1 FROM users WHERE email = 'admin@carrefour.test'
) AS admin_exists
\gset

\if :admin_exists
\else
  \warn The local admin account admin@carrefour.test was not found.
  ROLLBACK;
  \quit
\endif

WITH new_users AS (
    INSERT INTO users (email, password_hash, full_name)
    SELECT :'run_tag' || '-' || g || '@load.test',
           (SELECT password_hash FROM users WHERE email = 'admin@carrefour.test'),
           'Load Test User ' || g
    FROM generate_series(1, :user_count) AS g
    RETURNING id
), preferences AS (
    INSERT INTO user_preferences (
        user_id, channel_in_app, channel_email, delivery_mode,
        quiet_start, quiet_end, min_drop_percent
    )
    SELECT id, true, true, 'instant', NULL, NULL, 0
    FROM new_users
), lists AS (
    INSERT INTO wishlists (user_id, name, is_default)
    SELECT id, 'Load Test Wishlist', true
    FROM new_users
    RETURNING id, user_id
)
INSERT INTO wishlist_items (
    wishlist_id, user_id, product_id, added_price, notify_on_drop
)
SELECT l.id, l.user_id, p.id, p.old_price, true
FROM lists AS l
CROSS JOIN test_products AS p;

SELECT json_agg(
    json_build_object('id', id::text, 'price', new_price) ORDER BY id
)
FROM test_products;

COMMIT;
SQL

if [[ ! -s "$TMP_DIR/products.json" ]]; then
  echo "Test setup stopped before creating a product list." >&2
  exit 1
fi

cat > "$TMP_DIR/burst.js" <<'JS'
import http from 'k6/http';
import { check, fail } from 'k6';
import { SharedArray } from 'k6/data';
import exec from 'k6/execution';

const products = new SharedArray('test products', () =>
  JSON.parse(open('./products.json'))
);

const base = 'http://localhost:8000/api/v1';
const jsonHeaders = { 'Content-Type': 'application/json' };

export const options = {
  scenarios: {
    price_drop_burst: {
      executor: 'shared-iterations',
      vus: Number(__ENV.BURST_VUS),
      iterations: products.length,
      maxDuration: '10m',
    },
  },
  thresholds: {
    checks: ['rate==1'],
    dropped_iterations: ['count==0'],
  },
};

export function setup() {
  const response = http.post(`${base}/auth/login`, JSON.stringify({
    email: 'admin@carrefour.test',
    password: __ENV.ADMIN_PASSWORD,
  }), { headers: jsonHeaders });

  if (response.status !== 200) {
    fail(`Admin login failed with HTTP ${response.status}`);
  }

  const token = response.json('accessToken');
  if (!token) {
    fail('Admin login did not return an access token.');
  }
  return { token };
}

export default function ({ token }) {
  const product = products[exec.scenario.iterationInTest];

  const response = http.put(
    `${base}/admin/products/${product.id}/price`,
    JSON.stringify({ price: product.price, source: 'promo' }),
    {
      headers: { ...jsonHeaders, Authorization: `Bearer ${token}` },
      tags: { name: 'PUT /admin/products/:id/price' },
    },
  );

  if (!check(response, { 'price update returned 200': r => r.status === 200 })) {
    console.error(`Product ${product.id} returned HTTP ${response.status}`);
  }
}
JS

STARTED_AT="$(date +%s)"
echo "Triggering $PRODUCTS price drop(s) with up to $VUS concurrent requests..."

K6_EXIT=0
ADMIN_PASSWORD="$ADMIN_PASSWORD" BURST_VUS="$VUS" \
  k6 run "$TMP_DIR/burst.js" || K6_EXIT=$?
unset ADMIN_PASSWORD

if (( K6_EXIT != 0 )); then
  echo "k6 exited with status $K6_EXIT. Check its output for failed price updates."
fi

echo "Watching delivery every 2 seconds. Ctrl+C stops the watcher."
while true; do
  COUNTS="$(db -F '|' -v run_tag="$RUN_TAG" <<'SQL'
WITH channels(channel) AS (
    VALUES ('in_app'), ('email')
), run_jobs AS (
    SELECT d.channel, d.status
    FROM notification_deliveries AS d
    JOIN notifications AS n ON n.id = d.notification_id
    JOIN users AS u ON u.id = n.user_id
    WHERE u.email LIKE (:'run_tag' || '-%@load.test')
)
SELECT c.channel,
       COUNT(j.status),
       COUNT(*) FILTER (WHERE j.status = 'sent'),
       COUNT(*) FILTER (WHERE j.status = 'pending'),
       COUNT(*) FILTER (WHERE j.status = 'dead'),
       COUNT(*) FILTER (WHERE j.status = 'cancelled')
FROM channels AS c
LEFT JOIN run_jobs AS j ON j.channel = c.channel
GROUP BY c.channel
ORDER BY c.channel;
SQL
)"

  ELAPSED=$(( $(date +%s) - STARTED_AT ))
  echo "--- $ELAPSED seconds since k6 started ---"

  ALL_SENT=1
  while IFS='|' read -r channel created sent pending failed cancelled; do
    printf '%s | created=%s | sent=%s | pending=%s | failed=%s | cancelled=%s\n' \
      "$channel" "$created" "$sent" "$pending" "$failed" "$cancelled"

    if (( sent < EXPECTED_PER_CHANNEL )); then
      ALL_SENT=0
    fi
  done <<< "$COUNTS"

  if (( ALL_SENT == 1 )); then
    echo "Both channels reached $EXPECTED_PER_CHANNEL sent by the ${ELAPSED}s check."
    echo "Grafana run tag: $RUN_TAG"
    exit "$K6_EXIT"
  fi

  sleep 2
done