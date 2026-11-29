ALTER TABLE entry ADD COLUMN legacy_default INTEGER NOT NULL DEFAULT 0
    CHECK (legacy_default IN (0, 1)
        AND (legacy_default = 0 OR (parent_id IS NULL AND kind = 'folder')));
UPDATE entry SET legacy_default = 1 WHERE parent_id IS NULL AND kind = 'folder'
    AND library_name IS NULL AND state = 'active';

DROP INDEX entry_one_root;
CREATE UNIQUE INDEX entry_one_root ON entry(owner_account_id)
    WHERE state = 'active' AND parent_id IS NULL AND (legacy_default = 1 OR library_name IS NULL);

UPDATE installation SET schema_version=10;
PRAGMA user_version=10;
