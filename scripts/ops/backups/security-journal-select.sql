SELECT id
FROM security_journal
WHERE shipped_at IS NULL
ORDER BY recorded_at, id
LIMIT :'batch_size'::int;
