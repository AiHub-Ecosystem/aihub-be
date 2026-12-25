UPDATE security_journal
SET shipped_at = clock_timestamp()
WHERE id = ANY (string_to_array(:'ids', ',')::text[])
  AND shipped_at IS NULL;
