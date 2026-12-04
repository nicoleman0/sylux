DROP TRIGGER direct_grant_identity;
DROP TRIGGER direct_grant_disable;
DROP TRIGGER direct_grant_trash;

CREATE TRIGGER direct_grant_identity BEFORE INSERT ON direct_grant
WHEN NOT EXISTS(
    SELECT 1 FROM entry root
    JOIN account owner ON owner.account_id=root.owner_account_id AND owner.enabled=1
    JOIN account recipient ON recipient.account_id=NEW.recipient_account_id AND recipient.enabled=1
    WHERE root.entry_id=NEW.root_id AND root.owner_account_id=NEW.owner_account_id
      AND root.state='active'
      AND (root.kind='folder' OR (root.kind='file' AND NEW.permission='read'))
)
BEGIN
    SELECT RAISE(ABORT, 'invalid direct grant');
END;

CREATE TRIGGER direct_grant_file_read_only BEFORE UPDATE OF permission ON direct_grant
WHEN NEW.permission<>'read' AND EXISTS(
    SELECT 1 FROM entry WHERE entry_id=NEW.root_id AND kind='file'
)
BEGIN
    SELECT RAISE(ABORT, 'file grants are read-only');
END;

CREATE TRIGGER direct_grant_disable AFTER UPDATE OF enabled ON account
WHEN OLD.enabled=1 AND NEW.enabled=0
BEGIN
    DELETE FROM direct_grant WHERE owner_account_id=NEW.account_id
      AND EXISTS(SELECT 1 FROM entry WHERE entry_id=root_id AND kind='folder');
    DELETE FROM direct_grant WHERE recipient_account_id=NEW.account_id
      AND EXISTS(SELECT 1 FROM entry WHERE entry_id=root_id AND kind='folder');
END;

CREATE TRIGGER direct_grant_trash AFTER UPDATE OF state ON entry
WHEN OLD.state='active' AND NEW.state='deleted' AND NEW.kind='folder'
     AND EXISTS(SELECT 1 FROM direct_grant g JOIN entry root ON root.entry_id=g.root_id
                WHERE g.owner_account_id=NEW.owner_account_id AND root.kind='folder')
BEGIN
    DELETE FROM direct_grant WHERE owner_account_id=NEW.owner_account_id AND root_id IN (
        WITH RECURSIVE tree(entry_id) AS (
            SELECT NEW.entry_id
            UNION ALL
            SELECT child.entry_id FROM tree
            JOIN entry child ON child.parent_id=tree.entry_id
            WHERE child.owner_account_id=NEW.owner_account_id AND child.state='active' AND child.kind='folder'
        )
        SELECT entry_id FROM tree
    );
END;

CREATE TRIGGER direct_grant_remove AFTER INSERT ON removal_member
BEGIN
    DELETE FROM direct_grant WHERE root_id=NEW.entry_id;
END;

CREATE TABLE direct_file_bookmark (
    grant_id TEXT NOT NULL REFERENCES direct_grant(grant_id) ON DELETE CASCADE,
    entry_id TEXT NOT NULL REFERENCES entry(entry_id),
    PRIMARY KEY (entry_id, grant_id)
) STRICT;
CREATE INDEX direct_file_bookmark_grant ON direct_file_bookmark(grant_id);

UPDATE installation SET schema_version=12;
PRAGMA user_version=12;
