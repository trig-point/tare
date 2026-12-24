-- The bad-weather extra is part of a cart's tip, so a cart stores only what was added; null means none.
ALTER TABLE plan_settings ADD COLUMN weather_extra_cents INTEGER NOT NULL DEFAULT 0 CHECK (weather_extra_cents BETWEEN 0 AND 1000000);
ALTER TABLE plan_order_carts ADD COLUMN weather_extra_cents INTEGER CHECK (weather_extra_cents BETWEEN 0 AND 1000000);
