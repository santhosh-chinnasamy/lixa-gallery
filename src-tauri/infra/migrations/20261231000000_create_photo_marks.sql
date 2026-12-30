-- Star ratings (0..=5) and colour labels live separately from cull_flags so
-- they survive Unflag (cull_flags deletes rows on unflag).
CREATE TABLE IF NOT EXISTS photo_marks (
    path TEXT PRIMARY KEY NOT NULL,
    rating INTEGER NOT NULL DEFAULT 0 CHECK (rating >= 0 AND rating <= 5),
    label TEXT CHECK (label IS NULL OR label IN ('red', 'yellow', 'green', 'blue', 'purple')),
    updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS ix_photo_marks_rating ON photo_marks (rating);
CREATE INDEX IF NOT EXISTS ix_photo_marks_label ON photo_marks (label);
