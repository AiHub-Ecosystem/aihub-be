DELETE FROM security_journal
WHERE shipped_at < clock_timestamp() - INTERVAL '30 days';
