ALTER TABLE speaking_audio_assets
  ADD COLUMN staging_cleanup_pending boolean NOT NULL DEFAULT false;

CREATE INDEX speaking_audio_assets_staging_cleanup_idx -- squawk-ignore require-concurrent-index-creation -- partial index over the few pending rows; the runner replays migrations in a transaction
  ON speaking_audio_assets (staging_cleanup_pending)
  WHERE staging_cleanup_pending = true;
