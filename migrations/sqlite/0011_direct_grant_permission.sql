ALTER TABLE direct_grant ADD COLUMN permission TEXT NOT NULL DEFAULT 'read'
    CHECK(permission IN ('read', 'write'));
ALTER TABLE direct_grant ADD COLUMN permission_version INTEGER NOT NULL DEFAULT 1
    CHECK(permission_version > 0);
ALTER TABLE direct_grant ADD COLUMN allow_public_link_writes INTEGER NOT NULL DEFAULT 0
    CHECK(allow_public_link_writes IN (0, 1) AND (permission = 'write' OR allow_public_link_writes = 0));

CREATE TABLE direct_upload_binding (
    mutation_id TEXT PRIMARY KEY NOT NULL REFERENCES mutation(mutation_id) ON DELETE CASCADE,
    grant_id TEXT NOT NULL CHECK(length(grant_id)=32 AND grant_id NOT GLOB '*[^0-9a-f]*'),
    permission_version INTEGER NOT NULL CHECK(permission_version > 0),
    owner_account_id TEXT NOT NULL REFERENCES account(account_id),
    root_id TEXT NOT NULL REFERENCES entry(entry_id),
    parent_id TEXT NOT NULL REFERENCES entry(entry_id),
    replacement_entry_id TEXT REFERENCES entry(entry_id)
) STRICT;
CREATE INDEX mutation_pending_upload ON mutation(mutation_id)
    WHERE scope='upload_create' AND state IN ('admitted','publishing');

UPDATE installation SET schema_version=11;
PRAGMA user_version=11;
