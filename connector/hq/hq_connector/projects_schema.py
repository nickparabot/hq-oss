"""D9 HQ Projects storage (spec ``2026-11-hq-v2-chats-spec.md`` Part C, C.7; AC-P1).

Same ``<root>/hq/hq.db`` as the device table (WAL, 0600). Separate so store.py can create the
tables without importing projects.py (which imports the store).

Content rule (HQ-RS-10): ids, the project fields the user typed, the folder path (D9b) and the
client's retry references only. No session title, preview, prompt or message text column exists;
``GET projects/{id}/chats`` reads those from each profile's ``state.db`` at request time.

``ON DELETE CASCADE`` documents the relationship; the connector does not turn on SQLite foreign
keys, so ``projects.delete`` removes members and client refs explicitly in the same transaction.
"""
SCHEMA = """
CREATE TABLE IF NOT EXISTS projects (
    id                TEXT PRIMARY KEY,
    owner_id          TEXT NOT NULL,
    name              TEXT NOT NULL,
    name_key          TEXT NOT NULL,
    emoji             TEXT NOT NULL DEFAULT '',
    color             TEXT NOT NULL DEFAULT '',
    folder_path       TEXT NOT NULL DEFAULT '',
    archived          INTEGER NOT NULL DEFAULT 0,
    rev               INTEGER NOT NULL DEFAULT 1,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    created_by_device TEXT NOT NULL,
    UNIQUE (owner_id, name_key)
);
CREATE INDEX IF NOT EXISTS projects_by_owner ON projects (owner_id, archived);
CREATE TABLE IF NOT EXISTS project_members (
    owner_id        TEXT NOT NULL,
    kind            TEXT NOT NULL CHECK (kind IN ('session', 'room')),
    profile         TEXT NOT NULL,
    member_id       TEXT NOT NULL,
    project_id      TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    added_at        INTEGER NOT NULL,
    added_by_device TEXT NOT NULL,
    PRIMARY KEY (owner_id, kind, profile, member_id)
);
CREATE INDEX IF NOT EXISTS project_members_by_project ON project_members (project_id);
CREATE TABLE IF NOT EXISTS project_client_refs (
    owner_id    TEXT NOT NULL,
    device_id   TEXT NOT NULL,
    client_ref  TEXT NOT NULL,
    project_id  TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    created_at  INTEGER NOT NULL,
    PRIMARY KEY (owner_id, device_id, client_ref)
);
"""
