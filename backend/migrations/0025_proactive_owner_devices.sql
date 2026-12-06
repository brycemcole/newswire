-- Strictly scope proactive portfolio notifications and device context to the owning user's device token(s).

CREATE TABLE IF NOT EXISTS proactive_owner_devices (
  device_token TEXT PRIMARY KEY,
  updated_at TEXT NOT NULL
);
