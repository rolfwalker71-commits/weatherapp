-- 010: native Android app devices (Firebase Cloud Messaging), same shape as apns_devices
CREATE TABLE IF NOT EXISTS fcm_devices (
	token TEXT PRIMARY KEY,
	client_id TEXT NOT NULL,
	app_id TEXT,
	created_at TEXT NOT NULL DEFAULT (datetime('now')),
	updated_at TEXT NOT NULL DEFAULT (datetime('now')),
	last_success_at TEXT,
	last_error TEXT,
	last_error_at TEXT,
	failures INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_fcm_devices_client ON fcm_devices(client_id);
