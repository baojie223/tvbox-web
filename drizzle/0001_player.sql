CREATE TABLE IF NOT EXISTS tvbox_configs (
  viewer TEXT NOT NULL,
  id TEXT NOT NULL,
  body TEXT NOT NULL,
  expires INTEGER NOT NULL,
  PRIMARY KEY (viewer, id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS tvbox_config_expiry ON tvbox_configs (expires);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS tvbox_quark (
  viewer TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL,
  revision INTEGER NOT NULL
);
