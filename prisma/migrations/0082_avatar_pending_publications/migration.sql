CREATE TABLE avatar_pending_publications (
  object_key text COLLATE "C" PRIMARY KEY
    CHECK (object_key ~ '^users/usr_[0-9A-HJKMNP-TV-Z]{26}/avatar/ava_[0-9A-HJKMNP-TV-Z]{26}/original$'),
  started_at timestamptz(6) NOT NULL DEFAULT now()
);
