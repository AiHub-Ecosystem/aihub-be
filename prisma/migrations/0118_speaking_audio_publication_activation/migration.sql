UPDATE speaking_audio_publication_protocol
SET activated_at = clock_timestamp()
WHERE id = true AND activated_at IS NULL;
