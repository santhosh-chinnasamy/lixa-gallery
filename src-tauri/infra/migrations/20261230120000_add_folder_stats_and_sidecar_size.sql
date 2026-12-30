ALTER TABLE photos ADD COLUMN sidecar_size INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS folder_stats (
    root_path TEXT NOT NULL,
    folder_path TEXT NOT NULL,
    frame_count INTEGER NOT NULL DEFAULT 0,
    file_count INTEGER NOT NULL DEFAULT 0,
    total_bytes INTEGER NOT NULL DEFAULT 0,
    pair_count INTEGER NOT NULL DEFAULT 0,
    heic_count INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY (root_path, folder_path)
);
