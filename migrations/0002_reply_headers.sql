ALTER TABLE mail_messages ADD COLUMN reply_addresses TEXT NOT NULL DEFAULT '[]';
ALTER TABLE mail_messages ADD COLUMN message_id TEXT NOT NULL DEFAULT '';
ALTER TABLE mail_messages ADD COLUMN thread_references TEXT NOT NULL DEFAULT '';
