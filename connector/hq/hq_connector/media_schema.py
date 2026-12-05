"""M1 ``media`` table (media design section 2.5). Separate so store.py can create it without
importing media.py (which imports the store).

One row per minted id: the binding (device, profile, session, message, ordinal), where the file is
(the root's key and the path under it, never sent to a client), its fingerprint (dev, ino, size,
mtime_ns, ctime_ns; TEXT because inode numbers can exceed SQLite's signed 64-bit INTEGER), the
sniffed type and the lifetime. Revoking a device deletes its rows in the same transaction (store.py).
"""
SCHEMA = """
CREATE TABLE IF NOT EXISTS media (
    id          TEXT PRIMARY KEY,
    device_id   TEXT NOT NULL,
    profile     TEXT NOT NULL,
    session_id  TEXT NOT NULL,
    msg_row     INTEGER NOT NULL,
    msg_uid     TEXT NOT NULL DEFAULT '',
    ordinal     INTEGER NOT NULL,
    root_key    TEXT NOT NULL,
    relpath     TEXT NOT NULL,
    st_dev      TEXT NOT NULL,
    st_ino      TEXT NOT NULL,
    size        INTEGER NOT NULL,
    mtime_ns    TEXT NOT NULL,
    ctime_ns    TEXT NOT NULL DEFAULT '',
    mime        TEXT NOT NULL,
    kind        TEXT NOT NULL,
    name        TEXT NOT NULL,
    etag        TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS media_by_device ON media (device_id, expires_at);
CREATE INDEX IF NOT EXISTS media_by_binding ON media (device_id, profile, session_id, msg_row, ordinal);
"""


def migrate(conn) -> None:
    """Bring a ``media`` table created by an older connector up to this schema. M1.1 (N-2) added
    ``ctime_ns``: rows minted before it carry ``''``, never match a live fstat, and so answer 410
    once; the next manifest mints a fresh id."""
    cols = {row[1] for row in conn.execute("PRAGMA table_info(media)")}
    if cols and "ctime_ns" not in cols:
        conn.execute("ALTER TABLE media ADD COLUMN ctime_ns TEXT NOT NULL DEFAULT ''")
