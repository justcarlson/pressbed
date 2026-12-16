/**
 * The exact v1 to v4 DDL of `tailplan_server._SCHEMA_STATEMENTS`, copied byte for byte, then the
 * v5 to v7 DDL that this repository owns. The interop test compares v1 to v4 with the Python
 * table, so those four cannot drift.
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
  // v5 is owned by this repository: assets (file, media and site drafts), the content-addressed blob
  // table, resumable uploads, ingest jobs and API key scopes. `draft_search` is left alone.
  5: [
    "ALTER TABLE drafts ADD COLUMN kind TEXT NOT NULL DEFAULT 'doc'",
    "ALTER TABLE drafts ADD COLUMN mime_type TEXT",
    "ALTER TABLE drafts ADD COLUMN size_bytes INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE drafts ADD COLUMN sha256 TEXT",
    "ALTER TABLE drafts ADD COLUMN provenance_agent TEXT",
    "ALTER TABLE drafts ADD COLUMN provenance_source TEXT",
    "ALTER TABLE drafts ADD COLUMN trashed_at INTEGER",
    "ALTER TABLE drafts ADD COLUMN expires_at INTEGER",
    "ALTER TABLE drafts ADD COLUMN auto_summary TEXT",
    "ALTER TABLE drafts ADD COLUMN transcript TEXT",
    "ALTER TABLE drafts ADD COLUMN media_meta_json TEXT",
    "ALTER TABLE drafts ADD COLUMN pipeline_status TEXT NOT NULL DEFAULT 'none'",
    "ALTER TABLE drafts ADD COLUMN pipeline_done INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE drafts ADD COLUMN pipeline_total INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE api_keys ADD COLUMN scope TEXT NOT NULL DEFAULT 'rw'",
    "CREATE TABLE content_blobs (\n            sha256 TEXT PRIMARY KEY,\n            size_bytes INTEGER NOT NULL,\n            mime_type TEXT,\n            ref_count INTEGER NOT NULL DEFAULT 0,\n            leased_until INTEGER NOT NULL DEFAULT 0,\n            created_at INTEGER NOT NULL\n        )",
    "CREATE TABLE draft_assets (\n            draft_id TEXT NOT NULL REFERENCES drafts (draft_id)\n                ON DELETE CASCADE ON UPDATE CASCADE,\n            version INTEGER NOT NULL,\n            rel_path TEXT NOT NULL,\n            sha256 TEXT NOT NULL,\n            size_bytes INTEGER NOT NULL,\n            mime_type TEXT,\n            PRIMARY KEY (draft_id, version, rel_path)\n        ) WITHOUT ROWID",
    "CREATE TABLE draft_derivatives (\n            draft_id TEXT NOT NULL REFERENCES drafts (draft_id)\n                ON DELETE CASCADE ON UPDATE CASCADE,\n            version INTEGER NOT NULL,\n            kind TEXT NOT NULL,\n            sha256 TEXT NOT NULL,\n            mime_type TEXT,\n            size_bytes INTEGER NOT NULL,\n            width INTEGER,\n            height INTEGER,\n            created_at INTEGER NOT NULL,\n            PRIMARY KEY (draft_id, version, kind)\n        ) WITHOUT ROWID",
    "CREATE TABLE ingest_jobs (\n            id TEXT PRIMARY KEY,\n            draft_id TEXT NOT NULL,\n            version INTEGER NOT NULL,\n            step TEXT NOT NULL,\n            status TEXT NOT NULL,\n            attempts INTEGER NOT NULL DEFAULT 0,\n            error TEXT,\n            claimed_by TEXT,\n            claimed_at INTEGER,\n            created_at INTEGER NOT NULL,\n            updated_at INTEGER NOT NULL\n        )",
    "CREATE TABLE upload_sessions (\n            id TEXT PRIMARY KEY,\n            account_id TEXT NOT NULL,\n            expected_sha256 TEXT,\n            mime_type TEXT,\n            total_bytes INTEGER NOT NULL,\n            received_bytes INTEGER NOT NULL DEFAULT 0,\n            parts_json TEXT NOT NULL DEFAULT '[]',\n            expires_at INTEGER NOT NULL,\n            created_at INTEGER NOT NULL\n        )",
    "CREATE VIRTUAL TABLE asset_search USING fts5(\n            draft_id UNINDEXED, auto_summary, transcript, provenance_agent, filenames,\n            tokenize = 'unicode61 remove_diacritics 2'\n        )",
    "CREATE VIRTUAL TABLE asset_name_trigram USING fts5(\n            draft_id UNINDEXED, filenames,\n            tokenize = 'trigram'\n        )",
    "CREATE INDEX drafts_kind ON drafts (kind)",
    "CREATE INDEX drafts_trashed_at ON drafts (trashed_at)",
    "CREATE INDEX drafts_expires_at ON drafts (expires_at)",
    "CREATE INDEX content_blobs_gc ON content_blobs (ref_count, leased_until)",
    "CREATE INDEX ingest_jobs_status ON ingest_jobs (status, created_at)",
  ],
  // v6 is owned by this repository too: five grant roles, artifact columns and tables, the three
  // missing sha256 indexes, and the guarded revocation epoch. The order matters. `draft_grants` is
  // rebuilt first (the v3 pattern), so no trigger ever points at a table that is about to be dropped.
  6: [
    // Step 1: widen the grant role CHECK. SQLite cannot alter a CHECK, so rebuild the table.
    "CREATE TABLE draft_grants_v6 (\n            draft_id TEXT NOT NULL,\n            principal_type TEXT NOT NULL\n                CHECK (principal_type IN ('email', 'group', 'workspace', 'tailscale_login')),\n            principal_value TEXT NOT NULL CHECK (principal_value = lower(principal_value)),\n            role TEXT NOT NULL CHECK (role IN ('viewer', 'commenter', 'interactor', 'editor')),\n            granted_by TEXT,\n            created_at TEXT NOT NULL,\n            PRIMARY KEY (draft_id, principal_type, principal_value)\n        ) WITHOUT ROWID",
    "INSERT INTO draft_grants_v6\n            (draft_id, principal_type, principal_value, role, granted_by, created_at)\n            SELECT draft_id, principal_type, principal_value, role, granted_by, created_at\n            FROM draft_grants",
    "DROP TABLE draft_grants",
    "ALTER TABLE draft_grants_v6 RENAME TO draft_grants",
    "CREATE INDEX draft_grants_principal ON draft_grants (principal_type, principal_value)",
    // Step 2: artifact columns, the epoch, and the indexes.
    "ALTER TABLE drafts ADD COLUMN artifact_type TEXT",
    "ALTER TABLE drafts ADD COLUMN type_layer TEXT",
    "ALTER TABLE drafts ADD COLUMN caps_json TEXT",
    "ALTER TABLE drafts ADD COLUMN folder TEXT",
    "ALTER TABLE drafts ADD COLUMN subs_json TEXT",
    "ALTER TABLE drafts ADD COLUMN revocation_epoch INTEGER NOT NULL DEFAULT 0",
    "CREATE INDEX drafts_artifact_type ON drafts (artifact_type)",
    "CREATE INDEX drafts_folder ON drafts (folder)",
    "CREATE INDEX draft_assets_sha ON draft_assets (sha256)",
    "CREATE INDEX draft_derivatives_sha ON draft_derivatives (sha256)",
    "CREATE INDEX drafts_sha ON drafts (sha256)",
    // Step 3: artifact tables.
    "CREATE TABLE artifact_state (\n            draft_id TEXT PRIMARY KEY REFERENCES drafts (draft_id)\n                ON DELETE CASCADE ON UPDATE CASCADE,\n            doc_seq INTEGER NOT NULL DEFAULT 0,\n            doc_count INTEGER NOT NULL DEFAULT 0,\n            doc_bytes INTEGER NOT NULL DEFAULT 0,\n            dirty_at INTEGER,\n            indexed_at INTEGER,\n            checkpoint_at INTEGER\n        )",
    "CREATE TABLE artifact_docs (\n            draft_id TEXT NOT NULL REFERENCES drafts (draft_id)\n                ON DELETE CASCADE ON UPDATE CASCADE,\n            path TEXT NOT NULL,\n            rev INTEGER NOT NULL DEFAULT 1,\n            body TEXT NOT NULL,\n            size_bytes INTEGER NOT NULL,\n            updated_by TEXT,\n            updated_at TEXT NOT NULL,\n            PRIMARY KEY (draft_id, path)\n        ) WITHOUT ROWID",
    "CREATE VIRTUAL TABLE artifact_search USING fts5(\n            draft_id UNINDEXED, path UNINDEXED, body,\n            tokenize = 'unicode61 remove_diacritics 2'\n        )",
    "CREATE TABLE artifact_events (\n            seq INTEGER PRIMARY KEY AUTOINCREMENT,\n            draft_id TEXT NOT NULL,\n            kind TEXT NOT NULL,\n            path TEXT,\n            actor TEXT,\n            payload_json TEXT,\n            created_at INTEGER NOT NULL\n        )",
    "CREATE INDEX artifact_events_draft ON artifact_events (draft_id, seq)",
    "CREATE INDEX artifact_events_created ON artifact_events (created_at)",
    "CREATE TABLE artifact_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    "CREATE TABLE agent_machines (\n            machine_id TEXT PRIMARY KEY,\n            account_id TEXT NOT NULL,\n            name TEXT NOT NULL,\n            caps_json TEXT NOT NULL DEFAULT '{}',\n            token_expires_at TEXT,\n            last_seen_at INTEGER NOT NULL,\n            created_at TEXT NOT NULL\n        )",
    "CREATE TABLE global_epochs (name TEXT PRIMARY KEY, epoch INTEGER NOT NULL DEFAULT 0)",
    "INSERT OR IGNORE INTO global_epochs (name, epoch) VALUES ('rbac_epoch', 0)",
    // Step 4: guarded revocation triggers, after the `draft_grants` rename. The drafts trigger
    // lists its columns and never `revocation_epoch`, and its WHEN clause compares each access
    // column, so an autosave, a rename, a favorite or a no-op rewrite never bumps the epoch.
    // Nothing fires on a grant INSERT or an upgrade: a new collaborator revokes nobody.
    "CREATE TRIGGER drafts_revocation_epoch_bump\n            AFTER UPDATE OF account_id, deleted_at, disabled_at, trashed_at, expires_at,\n                artifact_type, caps_json, subs_json, doc ON drafts\n            WHEN OLD.account_id IS NOT NEW.account_id\n                OR OLD.deleted_at IS NOT NEW.deleted_at\n                OR OLD.disabled_at IS NOT NEW.disabled_at\n                OR OLD.trashed_at IS NOT NEW.trashed_at\n                OR OLD.expires_at IS NOT NEW.expires_at\n                OR OLD.artifact_type IS NOT NEW.artifact_type\n                OR OLD.caps_json IS NOT NEW.caps_json\n                OR OLD.subs_json IS NOT NEW.subs_json\n                OR COALESCE(json_extract(OLD.doc, '$.visibility'), '')\n                    IS NOT COALESCE(json_extract(NEW.doc, '$.visibility'), '')\n                OR COALESCE(json_extract(OLD.doc, '$.workspace'), '')\n                    IS NOT COALESCE(json_extract(NEW.doc, '$.workspace'), '')\n                OR COALESCE(json_extract(OLD.doc, '$.defaultRole'), '')\n                    IS NOT COALESCE(json_extract(NEW.doc, '$.defaultRole'), '')\n            BEGIN\n                UPDATE drafts SET revocation_epoch = revocation_epoch + 1\n                    WHERE draft_id = NEW.draft_id;\n            END",
    "CREATE TRIGGER draft_grants_revocation_delete\n            AFTER DELETE ON draft_grants\n            BEGIN\n                UPDATE drafts SET revocation_epoch = revocation_epoch + 1\n                    WHERE draft_id = OLD.draft_id;\n            END",
    "CREATE TRIGGER draft_grants_revocation_downgrade\n            AFTER UPDATE ON draft_grants\n            WHEN NEW.principal_type != OLD.principal_type\n                OR NEW.principal_value != OLD.principal_value\n                OR (NEW.role != OLD.role AND\n                    CASE NEW.role WHEN 'viewer' THEN 1 WHEN 'commenter' THEN 2\n                        WHEN 'interactor' THEN 3 WHEN 'editor' THEN 4 ELSE 0 END <\n                    CASE OLD.role WHEN 'viewer' THEN 1 WHEN 'commenter' THEN 2\n                        WHEN 'interactor' THEN 3 WHEN 'editor' THEN 4 ELSE 0 END)\n            BEGIN\n                UPDATE drafts SET revocation_epoch = revocation_epoch + 1\n                    WHERE draft_id = OLD.draft_id;\n            END",
  ],
  // v7 is owned by this repository: catalog columns that the dashboard filters and sorts in SQL
  // (version count, repository label, raw visibility and workspace), the hero image index, and the
  // indexes that keep 50k-item catalogs, blob ref counts and audit lookups off table scans. Every
  // statement is valid on Node SQLite and on Cloudflare Durable Object SQLite.
  7: [
    "ALTER TABLE drafts ADD COLUMN version_count INTEGER NOT NULL DEFAULT 1",
    "ALTER TABLE drafts ADD COLUMN repo_label TEXT",
    "ALTER TABLE drafts ADD COLUMN visibility TEXT",
    "ALTER TABLE drafts ADD COLUMN workspace TEXT",
    "ALTER TABLE drafts ADD COLUMN hero_url TEXT",
    "ALTER TABLE drafts ADD COLUMN hero_kind TEXT",
    "ALTER TABLE drafts ADD COLUMN hero_width INTEGER",
    "ALTER TABLE drafts ADD COLUMN hero_height INTEGER",
    "ALTER TABLE drafts ADD COLUMN hero_index_version INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE drafts ADD COLUMN hero_content_hash TEXT",
    "UPDATE drafts SET version_count = CASE\n" +
      "  WHEN (SELECT COUNT(*) FROM draft_versions v WHERE v.draft_id = drafts.draft_id) > 0\n" +
      "  THEN (SELECT COUNT(*) FROM draft_versions v WHERE v.draft_id = drafts.draft_id)\n" +
      "  ELSE MAX(1, COALESCE(latest_version, 1)) END",
    "UPDATE drafts SET repo_label = NULLIF(\n" +
      "  COALESCE(NULLIF(json_extract(doc, '$.repoOrg'), ''), '')\n" +
      "  || CASE WHEN NULLIF(json_extract(doc, '$.repoOrg'), '') IS NOT NULL\n" +
      "           AND NULLIF(json_extract(doc, '$.repoName'), '') IS NOT NULL THEN '/' ELSE '' END\n" +
      "  || COALESCE(NULLIF(json_extract(doc, '$.repoName'), ''), ''), '')",
    "UPDATE drafts SET visibility = json_extract(doc, '$.visibility'),\n" +
      "  workspace = json_extract(doc, '$.workspace')",
    "CREATE INDEX drafts_acct_live ON drafts\n" +
      "  (COALESCE(account_id, 'local'), deleted_at, trashed_at, archived_at, updated_at DESC)",
    "CREATE INDEX drafts_acct_fav ON drafts\n" +
      "  (COALESCE(account_id, 'local'), favorited_at DESC, updated_at DESC)\n" +
      "  WHERE deleted_at IS NULL AND trashed_at IS NULL AND archived_at IS NULL\n" +
      "    AND favorited_at IS NOT NULL",
    "CREATE INDEX drafts_acct_kind ON drafts\n" +
      "  (COALESCE(account_id, 'local'), kind, updated_at DESC)\n" +
      "  WHERE deleted_at IS NULL AND trashed_at IS NULL AND archived_at IS NULL",
    "CREATE INDEX drafts_acct_trashed ON drafts\n" +
      "  (COALESCE(account_id, 'local'), trashed_at DESC)\n" +
      "  WHERE deleted_at IS NULL AND trashed_at IS NOT NULL",
    "CREATE INDEX drafts_acct_pipeline ON drafts\n" +
      "  (COALESCE(account_id, 'local'), pipeline_status)\n" +
      "  WHERE deleted_at IS NULL AND trashed_at IS NULL\n" +
      "    AND pipeline_status IN ('queued', 'running')",
    "CREATE INDEX drafts_acct_repo ON drafts\n" +
      "  (COALESCE(account_id, 'local'), repo_label)\n" +
      "  WHERE deleted_at IS NULL AND trashed_at IS NULL AND repo_label IS NOT NULL",
    // Viewer arrows: the newest asset rows only, so a doc-heavy library never walks its docs.
    // `draft_id` breaks a tie, so assets saved in the same instant each have a place in the order.
    "CREATE INDEX drafts_acct_asset ON drafts\n" +
      "  (COALESCE(account_id, 'local'), updated_at DESC, draft_id DESC)\n" +
      "  WHERE deleted_at IS NULL AND trashed_at IS NULL AND archived_at IS NULL\n" +
      "    AND COALESCE(NULLIF(kind, ''), 'doc') <> 'doc'",
    "CREATE INDEX drafts_hero_reindex ON drafts (hero_index_version, kind) WHERE deleted_at IS NULL",
    "CREATE INDEX draft_assets_sha256 ON draft_assets (sha256)",
    "CREATE INDEX draft_derivatives_sha256 ON draft_derivatives (sha256)",
    "CREATE INDEX ingest_jobs_draft_ver ON ingest_jobs (draft_id, version, status)",
    "CREATE INDEX draft_grants_granted_by ON draft_grants (granted_by, created_at DESC)\n" +
      "  WHERE granted_by IS NOT NULL",
    "CREATE INDEX audit_events_target ON audit_events (event_type, target_id, id DESC)",
    // Readiness: the doc rows with no page object (almost always none), and the newest doc rows.
    "CREATE INDEX drafts_doc_unrecorded ON drafts (draft_id)\n" +
      "  WHERE COALESCE(kind, 'doc') = 'doc' AND (json_extract(doc, '$.currentObject') IS NULL\n" +
      "    OR json_extract(doc, '$.currentObject') = '')",
    "CREATE INDEX drafts_doc_updated ON drafts (updated_at DESC) WHERE COALESCE(kind, 'doc') = 'doc'",
  ],
};

export const SCHEMA_VERSION = 7;
