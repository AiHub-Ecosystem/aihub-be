ALTER TABLE speaking_audio_assets
  ADD COLUMN cleanup_claim_id text,
  ADD COLUMN cleanup_claim_expires_at timestamptz(6);
