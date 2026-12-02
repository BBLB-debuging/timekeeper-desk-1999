CREATE TABLE invites (
  write_hash TEXT PRIMARY KEY NOT NULL,
  read_hash TEXT NOT NULL UNIQUE,
  issuer TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  preset TEXT
);
--> statement-breakpoint
CREATE INDEX invites_expiry ON invites (expires_at);
--> statement-breakpoint
CREATE INDEX invites_issuer_time ON invites (issuer, created_at);
