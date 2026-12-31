CREATE TABLE IF NOT EXISTS photo_hashes (
    path TEXT PRIMARY KEY,
    mtime INTEGER NOT NULL,
    size INTEGER NOT NULL,
    dhash TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
