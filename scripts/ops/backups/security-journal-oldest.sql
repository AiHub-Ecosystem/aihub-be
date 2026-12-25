SELECT extract(epoch FROM min(recorded_at))::bigint
FROM security_journal
WHERE shipped_at IS NULL;
