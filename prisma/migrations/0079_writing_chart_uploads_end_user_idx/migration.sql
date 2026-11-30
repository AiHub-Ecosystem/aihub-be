-- Writing chart erasure finds one Organization and End-User ID pair's uploads
-- (#1550). The migration runner wraps each file in a transaction; the table
-- holds about 48 hours of uploads, so the transactional build is brief while
-- non-transactional migration support remains tracked in #283.
CREATE INDEX IF NOT EXISTS writing_chart_uploads_org_end_user_idx -- squawk-ignore require-concurrent-index-creation -- transactional runner exception accepted for end-user erasure; approved: #1550
  ON writing_chart_uploads (organization_id, end_user_id);
