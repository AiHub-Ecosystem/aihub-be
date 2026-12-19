-- A publication whose object write has no known outcome keeps a durable
-- marker until something confirms the origin settled (#1206, audit v29).
--
-- publication_started_at is cleared by the release path as soon as the client
-- promise rejects, so an operator revoke could not see a write still pending
-- at the origin. publication_unresolved_at is set when the object write
-- rejects and cleared only by a later confirmation (a successful publish, a
-- revoke delete, or the sweep finding no object). A row carrying it keeps
-- publicationPending true for the revoke command.
ALTER TABLE writing_chart_uploads
  ADD COLUMN IF NOT EXISTS publication_unresolved_at timestamptz(6);

-- Which attempt left the marker (its publication_started_at). A later
-- successful publication of another attempt must not clear it (#1206).
ALTER TABLE writing_chart_uploads
  ADD COLUMN IF NOT EXISTS publication_unresolved_attempt_at timestamptz(6);

-- The key one publication attempt writes. The public key is a server-side
-- copy made from it after the publication commits, so a late origin write from
-- an old attempt cannot land on the public key (#1206).
ALTER TABLE writing_chart_uploads
  ADD COLUMN IF NOT EXISTS generation_key text;

-- The revoke command and the sweep look for assets with an unresolved write.
CREATE INDEX IF NOT EXISTS writing_chart_uploads_unresolved_idx -- squawk-ignore require-concurrent-index-creation -- partial index over the few rows with an unresolved write; approved: #1206
  ON writing_chart_uploads (id)
  WHERE publication_unresolved_at IS NOT NULL;
