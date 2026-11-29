-- The v9 active-name index already reserves this key for each unnamed root.
UPDATE entry SET library_name='Files', library_name_key=x'46696c6573'
WHERE parent_id IS NULL AND kind='folder' AND library_name IS NULL;

DROP INDEX entry_one_root;
DROP INDEX entry_library_name;
DROP TRIGGER library_publication_identity;
ALTER TABLE entry DROP COLUMN library_display_name;

CREATE UNIQUE INDEX entry_library_name ON entry(owner_account_id, library_name_key)
    WHERE state='active' AND parent_id IS NULL AND kind='folder';

CREATE TRIGGER entry_insert_named_library BEFORE INSERT ON entry
WHEN NEW.parent_id IS NULL AND NEW.kind='folder' AND NEW.library_name IS NULL
BEGIN
    SELECT RAISE(ABORT, 'library name required');
END;

CREATE TRIGGER entry_update_named_library BEFORE UPDATE OF parent_id, kind, library_name ON entry
WHEN NEW.parent_id IS NULL AND NEW.kind='folder' AND NEW.library_name IS NULL
BEGIN
    SELECT RAISE(ABORT, 'library name required');
END;

CREATE TRIGGER library_publication_identity BEFORE INSERT ON library_publication
WHEN NOT EXISTS(
    SELECT 1 FROM entry root
    JOIN account owner ON owner.account_id=root.owner_account_id AND owner.enabled=1
    WHERE root.entry_id=NEW.root_id AND root.owner_account_id=NEW.owner_account_id
      AND root.library_name IS NOT NULL AND root.state='active'
)
BEGIN
    SELECT RAISE(ABORT, 'invalid library publication');
END;

UPDATE installation SET schema_version=10;
PRAGMA user_version=10;
