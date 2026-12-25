SELECT json_build_object(
  'database', current_database(),
  'id', id,
  'act', act,
  'organization_id', organization_id,
  'user_account_id', user_account_id,
  'recorded_at', to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
  'state', state
)::text
FROM security_journal
WHERE id = ANY (string_to_array(:'ids', ',')::text[])
ORDER BY recorded_at, id;
