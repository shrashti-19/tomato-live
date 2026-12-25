ALTER TABLE restaurants
  ADD COLUMN latitude DOUBLE PRECISION,
  ADD COLUMN longitude DOUBLE PRECISION,
  ADD CONSTRAINT restaurants_location_pair_check CHECK (
    (latitude IS NULL) = (longitude IS NULL)
    AND (
      latitude IS NULL
      OR (
        latitude BETWEEN -85.05112878 AND 85.05112878
        AND longitude BETWEEN -180 AND 180
      )
    )
  );

ALTER TABLE orders
  ADD COLUMN assigned_rider_id UUID REFERENCES riders(user_id) ON DELETE RESTRICT,
  ADD COLUMN assigned_at TIMESTAMPTZ,
  ADD COLUMN dispatch_status TEXT NOT NULL DEFAULT 'NOT_STARTED'
    CHECK (dispatch_status IN ('NOT_STARTED', 'SEARCHING', 'OFFERED', 'ASSIGNED', 'NO_RIDERS')),
  ADD CONSTRAINT orders_assignment_timestamp_check CHECK (
    (assigned_rider_id IS NULL AND assigned_at IS NULL)
    OR (assigned_rider_id IS NOT NULL AND assigned_at IS NOT NULL)
  );

CREATE INDEX orders_assigned_rider_active_idx
  ON orders (assigned_rider_id, status)
  WHERE assigned_rider_id IS NOT NULL;

CREATE TABLE rider_offers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id UUID NOT NULL REFERENCES riders(user_id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'REJECTED')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  responded_at TIMESTAMPTZ,
  UNIQUE (order_id, rider_id)
);

CREATE UNIQUE INDEX rider_offers_one_pending_per_order_idx
  ON rider_offers (order_id)
  WHERE status = 'PENDING';

CREATE INDEX rider_offers_rider_pending_idx
  ON rider_offers (rider_id, expires_at)
  WHERE status = 'PENDING';

CREATE TABLE dispatch_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  task_type TEXT NOT NULL CHECK (task_type IN ('DISPATCH_ORDER', 'EXPIRE_OFFER')),
  source_offer_id UUID REFERENCES rider_offers(id) ON DELETE CASCADE,
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  schedule_version INTEGER NOT NULL DEFAULT 0 CHECK (schedule_version >= 0),
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (task_type = 'DISPATCH_ORDER' OR source_offer_id IS NOT NULL)
);

CREATE UNIQUE INDEX dispatch_outbox_initial_order_idx
  ON dispatch_outbox (order_id)
  WHERE task_type = 'DISPATCH_ORDER' AND source_offer_id IS NULL;

CREATE UNIQUE INDEX dispatch_outbox_retry_offer_idx
  ON dispatch_outbox (source_offer_id)
  WHERE task_type = 'DISPATCH_ORDER' AND source_offer_id IS NOT NULL;

CREATE UNIQUE INDEX dispatch_outbox_expiry_offer_idx
  ON dispatch_outbox (source_offer_id)
  WHERE task_type = 'EXPIRE_OFFER';

CREATE INDEX dispatch_outbox_unpublished_idx
  ON dispatch_outbox (created_at)
  WHERE published_at IS NULL;

UPDATE orders
SET dispatch_status = 'SEARCHING'
WHERE status = 'READY' AND assigned_rider_id IS NULL;

INSERT INTO dispatch_outbox (order_id, task_type)
SELECT id, 'DISPATCH_ORDER'
FROM orders
WHERE status = 'READY' AND assigned_rider_id IS NULL
ON CONFLICT DO NOTHING;
