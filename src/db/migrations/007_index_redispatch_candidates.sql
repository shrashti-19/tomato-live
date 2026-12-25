CREATE INDEX IF NOT EXISTS restaurants_coordinates_idx
  ON restaurants (latitude, longitude)
  WHERE latitude IS NOT NULL AND longitude IS NOT NULL;

CREATE INDEX IF NOT EXISTS orders_ready_no_riders_restaurant_idx
  ON orders (restaurant_id, created_at, id)
  WHERE status = 'READY'
    AND dispatch_status = 'NO_RIDERS'
    AND assigned_rider_id IS NULL;
