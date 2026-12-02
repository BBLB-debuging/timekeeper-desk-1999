CREATE TABLE intake_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key_hash TEXT NOT NULL UNIQUE,
  reference TEXT NOT NULL UNIQUE,
  issuer TEXT NOT NULL,
  submitted_at INTEGER NOT NULL,
  preset TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX intake_request_time ON intake_requests (submitted_at);
--> statement-breakpoint
CREATE INDEX intake_request_issuer ON intake_requests (issuer, submitted_at);
