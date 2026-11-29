/**
 * The exact v1 to v4 DDL of `tailplan_server._SCHEMA_STATEMENTS`, copied byte for byte.
 * The interop test compares this table with the Python one, so the two cannot drift.
 */
export const SCHEMA_STATEMENTS: Readonly<Record<number, ReadonlyArray<string>>> = {
  1: [
    "CREATE TABLE meta_extra (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    "CREATE TABLE accounts (\n            account_id TEXT PRIMARY KEY,\n            name TEXT,\n            doc TEXT NOT NULL\n        )",
    "CREATE TABLE drafts (\n            draft_id TEXT PRIMARY KEY,\n            account_id TEXT,\n            slug TEXT,\n            title TEXT,\n            latest_version INTEGER,\n            created_at TEXT,\n            updated_at TEXT,\n            deleted_at TEXT,\n            disabled_at TEXT,\n            favorited_at TEXT,\n            doc TEXT NOT NULL\n        )",
    "CREATE INDEX drafts_account ON drafts (account_id, updated_at)",
    "CREATE INDEX drafts_slug ON drafts (slug) WHERE slug IS NOT NULL",
    "CREATE TABLE draft_versions (\n            draft_id TEXT NOT NULL REFERENCES drafts (draft_id)\n                ON DELETE CASCADE ON UPDATE CASCADE,\n            version_number INTEGER NOT NULL,\n            version_id TEXT,\n            created_at TEXT,\n            file_sha256 TEXT,\n            doc TEXT NOT NULL,\n            PRIMARY KEY (draft_id, version_number)\n        ) WITHOUT ROWID",
    "CREATE TABLE api_keys (\n            key_id TEXT PRIMARY KEY,\n            account_id TEXT,\n            name TEXT,\n            key_hash TEXT,\n            created_at TEXT,\n            last_used_at TEXT,\n            revoked_at TEXT,\n            doc TEXT NOT NULL\n        )",
    "CREATE INDEX api_keys_hash ON api_keys (key_hash)",
    "CREATE TABLE idempotency_keys (\n            seq INTEGER PRIMARY KEY AUTOINCREMENT,\n            request_key TEXT NOT NULL UNIQUE,\n            fingerprint TEXT,\n            doc TEXT NOT NULL\n        )",
  ],
  2: [
    "CREATE TABLE principals (\n            issuer TEXT NOT NULL,\n            subject TEXT NOT NULL,\n            account_id TEXT NOT NULL,\n            email TEXT,\n            email_verified INTEGER NOT NULL DEFAULT 0,\n            display_name TEXT,\n            groups_json TEXT NOT NULL DEFAULT '[]',\n            instance_role TEXT,\n            workspaces_json TEXT NOT NULL DEFAULT '{}',\n            session_epoch INTEGER NOT NULL DEFAULT 0,\n            last_login_at TEXT,\n            created_at TEXT NOT NULL,\n            updated_at TEXT NOT NULL,\n            PRIMARY KEY (issuer, subject)\n        ) WITHOUT ROWID",
    "CREATE INDEX principals_account ON principals (account_id)",
    "CREATE TABLE sessions (\n            session_id TEXT PRIMARY KEY,\n            account_id TEXT NOT NULL,\n            principal_issuer TEXT,\n            principal_subject TEXT,\n            idp_session_id TEXT,\n            api_key_id TEXT,\n            csrf TEXT NOT NULL,\n            auth_method TEXT NOT NULL,\n            epoch INTEGER NOT NULL DEFAULT 0,\n            expires_at INTEGER NOT NULL,\n            revoked_at TEXT,\n            created_at TEXT NOT NULL\n        )",
    "CREATE INDEX sessions_principal ON sessions (principal_issuer, principal_subject)",
    "CREATE INDEX sessions_idp ON sessions (principal_issuer, idp_session_id)",
    "CREATE TABLE draft_grants (\n            draft_id TEXT NOT NULL,\n            principal_type TEXT NOT NULL CHECK (principal_type IN ('email', 'group', 'workspace')),\n            principal_value TEXT NOT NULL CHECK (principal_value = lower(principal_value)),\n            role TEXT NOT NULL CHECK (role IN ('viewer', 'editor')),\n            granted_by TEXT,\n            created_at TEXT NOT NULL,\n            PRIMARY KEY (draft_id, principal_type, principal_value)\n        ) WITHOUT ROWID",
    "CREATE INDEX draft_grants_principal ON draft_grants (principal_type, principal_value)",
    "CREATE TABLE device_codes (\n            device_code_hash TEXT PRIMARY KEY,\n            user_code TEXT NOT NULL UNIQUE,\n            client_name TEXT,\n            status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'consumed')),\n            account_id TEXT,\n            issued_key TEXT,\n            expires_at INTEGER NOT NULL,\n            created_at TEXT NOT NULL\n        )",
    "CREATE TABLE audit_events (\n            id INTEGER PRIMARY KEY AUTOINCREMENT,\n            ts TEXT NOT NULL,\n            event_type TEXT NOT NULL,\n            actor_account_id TEXT,\n            actor_email TEXT,\n            target_type TEXT,\n            target_id TEXT,\n            outcome TEXT NOT NULL,\n            detail_json TEXT NOT NULL DEFAULT '{}'\n        )",
    "CREATE INDEX audit_events_type ON audit_events (event_type, id)",
    "CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON audit_events\n            BEGIN SELECT RAISE(ABORT, 'audit events are append-only'); END",
    "CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON audit_events\n            BEGIN SELECT RAISE(ABORT, 'audit events are append-only'); END",
  ],
  3: [
    "CREATE TABLE draft_grants_v3 (\n            draft_id TEXT NOT NULL,\n            principal_type TEXT NOT NULL\n                CHECK (principal_type IN ('email', 'group', 'workspace', 'tailscale_login')),\n            principal_value TEXT NOT NULL CHECK (principal_value = lower(principal_value)),\n            role TEXT NOT NULL CHECK (role IN ('viewer', 'editor')),\n            granted_by TEXT,\n            created_at TEXT NOT NULL,\n            PRIMARY KEY (draft_id, principal_type, principal_value)\n        ) WITHOUT ROWID",
    "INSERT OR IGNORE INTO draft_grants_v3\n            (draft_id, principal_type, principal_value, role, granted_by, created_at)\n            SELECT draft_id,\n                   CASE WHEN principal_type = 'email'\n                             AND substr(principal_value, instr(principal_value, '@') + 1) NOT LIKE '%.%'\n                        THEN 'tailscale_login' ELSE principal_type END,\n                   principal_value, role, granted_by, created_at\n            FROM draft_grants",
    "DROP TABLE draft_grants",
    "ALTER TABLE draft_grants_v3 RENAME TO draft_grants",
    "CREATE INDEX draft_grants_principal ON draft_grants (principal_type, principal_value)",
    "UPDATE principals SET email = NULL, email_verified = 0\n            WHERE issuer = 'tailscale' AND email IS NOT NULL\n              AND substr(email, instr(email, '@') + 1) NOT LIKE '%.%'",
  ],
  4: [
    "ALTER TABLE drafts ADD COLUMN archived_at TEXT",
    "CREATE TABLE draft_tags (\n            draft_id TEXT NOT NULL REFERENCES drafts (draft_id)\n                ON DELETE CASCADE ON UPDATE CASCADE,\n            tag TEXT NOT NULL CHECK (tag = lower(tag)),\n            PRIMARY KEY (draft_id, tag)\n        ) WITHOUT ROWID",
    "CREATE INDEX draft_tags_tag ON draft_tags (tag)",
    "CREATE VIRTUAL TABLE draft_search USING fts5(\n            draft_id UNINDEXED, title, slug, description, tags, body,\n            tokenize = 'unicode61 remove_diacritics 2'\n        )",
  ],
};

export const SCHEMA_VERSION = 4;
