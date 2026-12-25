ALTER TABLE restaurants
  DROP CONSTRAINT restaurants_location_pair_check,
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
