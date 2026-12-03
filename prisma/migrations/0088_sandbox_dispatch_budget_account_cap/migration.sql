-- Snapshot existing reservations into the customer pool before applying the account cap.
ALTER TABLE sandbox_dispatch_reservations
  ADD COLUMN IF NOT EXISTS pool text NOT NULL DEFAULT 'customer';

ALTER TABLE sandbox_dispatch_reservations
  ADD CONSTRAINT sandbox_dispatch_reservations_pool_check
  CHECK (pool IN ('customer', 'standing')) NOT VALID;
