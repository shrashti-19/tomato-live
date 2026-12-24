CREATE TABLE IF NOT EXISTS riders (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity SMALLINT NOT NULL DEFAULT 2 CHECK (capacity >= 1),
  availability_status TEXT NOT NULL DEFAULT 'AVAILABLE' CHECK (
    availability_status IN ('AVAILABLE', 'BUSY', 'UNAVAILABLE')
  ),
  last_seen_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS riders_availability_capacity_idx
  ON riders (availability_status, capacity);

INSERT INTO riders (user_id)
SELECT id
FROM users
WHERE role = 'rider'
ON CONFLICT (user_id) DO NOTHING;
