CREATE TABLE IF NOT EXISTS mail_messages (
  position INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  folder TEXT NOT NULL CHECK (folder IN ('sent', 'inbox')),
  owner TEXT NOT NULL,
  sender TEXT NOT NULL,
  recipients TEXT NOT NULL,
  cc TEXT NOT NULL,
  bcc TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  attachment_names TEXT NOT NULL,
  archived_at TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS mail_messages_folder_owner_position
  ON mail_messages(folder, owner, position DESC);
