//! Shared reads and exposure checks are separate from private namespace authority.

use std::collections::BTreeSet;

use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};

use super::{
    library_publication,
    namespace::{self, Entry, NamespaceError},
    search::SearchHit,
    upload::folder_etag,
};

#[derive(Clone, Copy, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum GrantPermission {
    #[default]
    Read,
    Write,
}

impl GrantPermission {
    fn from_write(writable: bool) -> Self {
        if writable { Self::Write } else { Self::Read }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
        }
    }
}

#[derive(Serialize)]
pub(crate) struct Grant {
    pub id: String,
    pub handle: String,
    pub permission: GrantPermission,
    pub permission_version: i64,
    pub allow_public_link_writes: bool,
}

#[derive(Clone, Copy)]
pub(crate) struct GrantSettings {
    pub permission: GrantPermission,
    pub allow_public_link_writes: bool,
}

fn read_grant(row: &rusqlite::Row<'_>) -> rusqlite::Result<Grant> {
    Ok(Grant {
        id: row.get(0)?,
        handle: row.get(1)?,
        permission: GrantPermission::from_write(row.get(2)?),
        permission_version: row.get(3)?,
        allow_public_link_writes: row.get(4)?,
    })
}

fn validate_settings(path: &[Entry], settings: GrantSettings) -> Result<(), NamespaceError> {
    if (settings.permission == GrantPermission::Write
        && !matches!(path, [entry] if entry.kind == "folder"))
        || (settings.permission == GrantPermission::Read && settings.allow_public_link_writes)
    {
        return Err(NamespaceError::InvalidDestination);
    }
    Ok(())
}

pub(crate) fn suggest_recipients(
    db: &Connection,
    owner: &str,
    root: &str,
    query: &str,
) -> Result<Vec<String>, NamespaceError> {
    namespace::entry_path(db, owner, root)?;
    let query = query.trim();
    if query.is_empty() || query.len() > 64 {
        return Ok(Vec::new());
    }
    db.prepare(
        "SELECT a.handle FROM account a
         WHERE a.enabled=1 AND a.account_id<>?1 AND instr(a.handle,?3)>0
           AND NOT EXISTS (
               SELECT 1 FROM direct_grant g
               WHERE g.root_id=?2 AND g.recipient_account_id=a.account_id
           )
         ORDER BY (a.handle=?3) DESC,a.handle LIMIT 10",
    )
    .and_then(|mut stmt| {
        stmt.query_map(params![owner, root, query.to_ascii_lowercase()], |row| {
            row.get(0)
        })?
        .collect()
    })
    .map_err(|_| NamespaceError::Sql)
}

#[derive(Serialize)]
pub(crate) struct ManagedGrant {
    #[serde(flatten)]
    grant: Grant,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    suspended: bool,
}

pub(crate) fn manage(
    db: &Connection,
    owner: &str,
    root: &str,
) -> Result<Vec<ManagedGrant>, NamespaceError> {
    namespace::entry_path(db, owner, root)?;
    db.prepare(
        "SELECT g.grant_id,a.handle,g.permission='write',g.permission_version,g.allow_public_link_writes, NOT a.enabled
         FROM direct_grant g
         JOIN account a ON a.account_id=g.recipient_account_id
         WHERE g.owner_account_id=?1 AND g.root_id=?2 ORDER BY a.handle",
    )
    .and_then(|mut stmt| {
        stmt.query_map(params![owner, root], |row| {
            Ok(ManagedGrant { grant: read_grant(row)?, suspended: row.get(5)? })
        })?.collect()
    })
    .map_err(|_| NamespaceError::Sql)
}

#[derive(Serialize)]
pub(crate) struct Outgoing {
    #[serde(flatten)]
    pub grant: Grant,
    pub root_id: String,
    pub item: String,
    pub location: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub suspended: bool,
}

/// Include suspended file grants so the owner can revoke access before it resumes.
pub(crate) fn outgoing(db: &Connection, owner: &str) -> Result<Vec<Outgoing>, NamespaceError> {
    let rows = db
        .prepare(
            "SELECT g.grant_id,a.handle,g.permission='write',g.permission_version,g.allow_public_link_writes,
                    g.root_id,coalesce(e.library_name,e.original_name),e.parent_id,e.state='active' AND a.enabled=1
             FROM direct_grant g
             JOIN account a ON a.account_id=g.recipient_account_id
             JOIN entry e ON e.entry_id=g.root_id AND e.owner_account_id=g.owner_account_id
             WHERE g.owner_account_id=?1 AND (e.kind='file' OR (e.state='active' AND a.enabled=1))
             ORDER BY a.handle,g.grant_id",
        )
        .and_then(|mut stmt| {
            stmt.query_map([owner], |row| {
                Ok((read_grant(row)?, row.get(5)?, row.get(6)?, row.get::<_, Option<String>>(7)?, row.get::<_, bool>(8)?))
            })?.collect::<Result<Vec<_>, _>>()
        })
        .map_err(|_| NamespaceError::Sql)?;
    let mut items = Vec::with_capacity(rows.len());
    for (grant, root_id, item, parent, mut active) in rows {
        let location = match parent {
            Some(parent) => match namespace::folder_path(db, owner, &parent) {
                Ok(path) => path
                    .into_iter()
                    .map(|part| part.name)
                    .collect::<Vec<_>>()
                    .join(" / "),
                Err(NamespaceError::NotFound) => {
                    active = false;
                    String::new()
                }
                Err(error) => return Err(error),
            },
            None => String::new(),
        };
        items.push(Outgoing {
            grant,
            root_id,
            item,
            location,
            suspended: !active,
        });
    }
    Ok(items)
}

pub(crate) fn grant(
    tx: &Transaction<'_>,
    owner: &str,
    root: &str,
    handle: &str,
    settings: GrantSettings,
) -> Result<Grant, NamespaceError> {
    let path = namespace::entry_path(tx, owner, root)?;
    validate_settings(&path, settings)?;
    let recipient: String = tx
        .query_row(
            "SELECT account_id FROM account WHERE handle=?1 AND enabled=1 AND account_id<>?2",
            params![handle, owner],
            |row| row.get(0),
        )
        .optional()
        .map_err(|_| NamespaceError::Sql)?
        .ok_or(NamespaceError::NotFound)?;
    let proposed = namespace::id()?;
    tx.execute(
        "INSERT INTO direct_grant(grant_id,owner_account_id,recipient_account_id,root_id,permission,allow_public_link_writes)
         VALUES (?1,?2,?3,?4,?5,?6) ON CONFLICT(root_id,recipient_account_id) DO NOTHING",
        params![proposed, owner, recipient, root, settings.permission.as_str(), settings.allow_public_link_writes],
    )
    .map_err(|_| NamespaceError::Sql)?;
    tx.query_row(
        "SELECT grant_id,?3,permission='write',permission_version,allow_public_link_writes
         FROM direct_grant WHERE root_id=?1 AND recipient_account_id=?2",
        params![root, recipient, handle],
        read_grant,
    )
    .map_err(|_| NamespaceError::Sql)
}

pub(crate) fn set_permission(
    tx: &Transaction<'_>,
    owner: &str,
    id: &str,
    permission: GrantPermission,
    allow_public_link_writes: Option<bool>,
    expected_version: i64,
) -> Result<Grant, NamespaceError> {
    let (root, handle, previous_option) = tx
        .query_row(
            "SELECT g.root_id,a.handle,g.allow_public_link_writes FROM direct_grant g
             JOIN account a ON a.account_id=g.recipient_account_id AND a.enabled=1
             WHERE g.grant_id=?1 AND g.owner_account_id=?2",
            params![id, owner],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, bool>(2)?,
                ))
            },
        )
        .optional()
        .map_err(|_| NamespaceError::Sql)?
        .ok_or(NamespaceError::NotFound)?;
    let path = namespace::entry_path(tx, owner, &root)?;
    let settings = GrantSettings {
        permission,
        allow_public_link_writes: allow_public_link_writes
            .unwrap_or(permission == GrantPermission::Write && previous_option),
    };
    validate_settings(&path, settings)?;
    tx.query_row(
        "UPDATE direct_grant SET permission=?3,allow_public_link_writes=?6,
             permission_version=permission_version+(permission<>?3 OR allow_public_link_writes<>?6)
         WHERE grant_id=?1 AND owner_account_id=?2 AND permission_version=?4
         RETURNING grant_id,?5,permission='write',permission_version,allow_public_link_writes",
        params![
            id,
            owner,
            permission.as_str(),
            expected_version,
            handle,
            settings.allow_public_link_writes
        ],
        read_grant,
    )
    .optional()
    .map_err(|_| NamespaceError::Sql)?
    .ok_or(NamespaceError::Stale)
}

pub(crate) fn revoke(tx: &Transaction<'_>, owner: &str, id: &str) -> rusqlite::Result<bool> {
    tx.execute(
        "DELETE FROM direct_grant WHERE grant_id=?1 AND owner_account_id=?2",
        params![id, owner],
    )
    .map(|count| count == 1)
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WriteGrant {
    pub id: String,
    pub version: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct WriteBinding {
    pub grant: WriteGrant,
    pub owner: String,
    pub root: String,
}

pub(crate) struct SelectedGrant {
    pub owner: String,
    pub root: String,
    pub file_root: bool,
    pub permission: GrantPermission,
    pub permission_version: i64,
    allow_public_link_writes: bool,
}

impl SelectedGrant {
    pub(crate) fn resolve(
        db: &Connection,
        recipient: &str,
        id: &str,
    ) -> Result<Self, NamespaceError> {
        db.query_row(
            "SELECT g.owner_account_id,g.root_id,g.permission='write',g.permission_version,g.allow_public_link_writes,e.kind='file'
             FROM direct_grant g
             JOIN account o ON o.account_id=g.owner_account_id AND o.enabled=1
             JOIN account r ON r.account_id=g.recipient_account_id AND r.enabled=1
             JOIN entry e ON e.entry_id=g.root_id AND e.owner_account_id=g.owner_account_id
             WHERE g.grant_id=?1 AND g.recipient_account_id=?2",
            params![id, recipient],
            |row| {
                Ok(Self {
                    owner: row.get(0)?,
                    root: row.get(1)?,
                    file_root: row.get(5)?,
                    permission: GrantPermission::from_write(row.get(2)?),
                    permission_version: row.get(3)?,
                    allow_public_link_writes: row.get(4)?,
                })
            },
        )
        .optional()
        .map_err(|_| NamespaceError::Sql)?
        .ok_or(NamespaceError::NotFound)
    }

    pub(crate) fn path(&self, db: &Connection, folder: &str) -> Result<SharedPath, NamespaceError> {
        if self.file_root {
            return Err(NamespaceError::NotFound);
        }
        let mut folders = namespace::folder_path(db, &self.owner, folder)?;
        let depth = folders.len() as i64 - 1;
        let first = folders
            .iter()
            .position(|entry| entry.id == self.root)
            .ok_or(NamespaceError::NotFound)?;
        folders.drain(..first);
        folders[0].parent_id = None;
        Ok(SharedPath {
            owner: self.owner.clone(),
            folders,
            depth,
        })
    }
}

pub(crate) enum WriteTargets<'a> {
    Parent(&'a str),
    Item(&'a str),
    Move { item: &'a str, destination: &'a str },
}

pub(crate) struct WriteScope {
    pub binding: WriteBinding,
    allow_public_link_writes: bool,
}

impl WriteScope {
    pub(crate) fn check_contribution(
        &self,
        db: &Connection,
        parent: &str,
        now: i64,
    ) -> Result<(), NamespaceError> {
        if !self.allow_public_link_writes {
            let path = namespace::folder_path(db, &self.binding.owner, parent)?;
            if !super::public_links::inherited(db, &self.binding.owner, &path, now)?.is_empty() {
                return Err(NamespaceError::SharingConfirmationRequired);
            }
        }
        Ok(())
    }
}

pub(crate) fn resolve_write(
    db: &Connection,
    actor: &str,
    grant: &WriteGrant,
    targets: WriteTargets<'_>,
) -> Result<WriteScope, NamespaceError> {
    let selected = SelectedGrant::resolve(db, actor, &grant.id)?;
    if selected.file_root
        || selected.permission != GrantPermission::Write
        || selected.permission_version != grant.version
    {
        return Err(NamespaceError::NotFound);
    }
    let verify_parent = |parent: &str| {
        let path = namespace::folder_path(db, &selected.owner, parent)?;
        if path[0].id != selected.root {
            return Err(NamespaceError::NotFound);
        }
        Ok(())
    };
    let verify_item = |item| {
        let parent: String = db.query_row(
            "SELECT parent_id FROM entry
             WHERE entry_id=?1 AND owner_account_id=?2 AND state='active' AND parent_id IS NOT NULL",
            params![item, selected.owner],
            |row| row.get(0),
        ).optional().map_err(|_| NamespaceError::Sql)?.ok_or(NamespaceError::NotFound)?;
        verify_parent(&parent)
    };
    match targets {
        WriteTargets::Parent(parent) => verify_parent(parent)?,
        WriteTargets::Item(item) => verify_item(item)?,
        WriteTargets::Move { item, destination } => {
            verify_item(item)?;
            verify_parent(destination)?;
        }
    }
    Ok(WriteScope {
        binding: WriteBinding {
            grant: grant.clone(),
            owner: selected.owner,
            root: selected.root,
        },
        allow_public_link_writes: selected.allow_public_link_writes,
    })
}

#[derive(Serialize)]
pub(crate) struct Incoming {
    entry: IncomingEntry,
    pub owner: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission: Option<GrantPermission>,
}

#[derive(Serialize)]
struct IncomingEntry {
    #[serde(flatten)]
    entry: Entry,
    #[serde(skip_serializing_if = "Option::is_none")]
    size: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    modified_at: Option<i64>,
}

#[derive(Clone, Copy)]
pub(crate) enum IncomingScope {
    Direct,
    Published,
}

pub(crate) fn search_roots(
    db: &Connection,
    recipient: &str,
    scope: IncomingScope,
) -> Result<(Vec<SharedPath>, Vec<SearchHit>), NamespaceError> {
    let mut roots = Vec::new();
    let mut files = Vec::new();
    for grant in incoming(db, recipient, scope)? {
        let IncomingEntry {
            entry,
            size,
            modified_at,
        } = grant.entry;
        if entry.kind == "file" {
            files.push(SearchHit {
                entry,
                size,
                modified_at,
                location: Vec::new(),
            });
            continue;
        }
        let path = resolve_path(
            db,
            recipient,
            &entry.id,
            matches!(scope, IncomingScope::Published),
        )?;
        if path.folders.len() == 1 {
            roots.push(path);
        }
    }
    Ok((roots, files))
}

pub(crate) fn incoming(
    db: &Connection,
    recipient: &str,
    scope: IncomingScope,
) -> Result<Vec<Incoming>, NamespaceError> {
    let mut stmt = db.prepare(match scope {
        IncomingScope::Direct => "SELECT e.entry_id,coalesce(e.library_name,e.original_name),e.generation,a.handle,g.grant_id,g.permission='write',
                    e.kind,e.owner_account_id,e.parent_id,v.length,v.committed_at
            FROM direct_grant g
            JOIN account a ON a.account_id=g.owner_account_id AND a.enabled=1
            JOIN account r ON r.account_id=g.recipient_account_id AND r.enabled=1
            JOIN entry e ON e.entry_id=g.root_id AND e.owner_account_id=g.owner_account_id
            LEFT JOIN revision v ON v.revision_id=e.current_revision_id AND v.entry_id=e.entry_id AND e.kind='file'
            WHERE g.recipient_account_id=?1 AND e.state='active'
            ORDER BY 2,a.handle,e.entry_id",
        IncomingScope::Published => "SELECT e.entry_id,e.library_name,e.generation,a.handle,NULL,NULL,e.kind,e.owner_account_id,e.parent_id,NULL,NULL
            FROM library_publication p
            JOIN account a ON a.account_id=p.owner_account_id AND a.enabled=1
            JOIN account r ON r.account_id=?1 AND r.enabled=1
            JOIN entry e ON e.entry_id=p.root_id AND e.owner_account_id=p.owner_account_id
            WHERE e.state='active' AND e.library_name IS NOT NULL
            ORDER BY 2,a.handle,e.entry_id",
    }).map_err(|_| NamespaceError::Sql)?;
    let rows = stmt
        .query_map([recipient], |row| {
            let id: String = row.get(0)?;
            let generation: i64 = row.get(2)?;
            let item = Incoming {
                entry: IncomingEntry {
                    entry: Entry {
                        etag: folder_etag(&id, generation as u64),
                        id,
                        parent_id: None,
                        name: row.get(1)?,
                        kind: row.get(6)?,
                        generation,
                    },
                    size: row.get(9)?,
                    modified_at: row.get(10)?,
                },
                owner: row.get(3)?,
                grant_id: row.get(4)?,
                permission: row
                    .get::<_, Option<bool>>(5)?
                    .map(GrantPermission::from_write),
            };
            Ok((
                item,
                row.get::<_, String>(7)?,
                row.get::<_, Option<String>>(8)?,
            ))
        })
        .map_err(|_| NamespaceError::Sql)?;
    let mut items = Vec::new();
    for row in rows {
        let (item, owner, parent) = row.map_err(|_| NamespaceError::Sql)?;
        if item.entry.entry.kind == "file" {
            let parent = parent.ok_or(NamespaceError::Sql)?;
            match namespace::folder_path(db, &owner, &parent) {
                Ok(_) => {}
                Err(NamespaceError::NotFound) => continue,
                Err(error) => return Err(error),
            }
        }
        items.push(item);
    }
    Ok(items)
}

/// This result is valid only for the snapshot that resolved it.
pub(crate) struct SharedPath {
    pub owner: String,
    pub folders: Vec<Entry>,
    pub depth: i64,
}

pub(crate) fn path(
    db: &Connection,
    recipient: &str,
    folder: &str,
) -> Result<SharedPath, NamespaceError> {
    resolve_path(db, recipient, folder, true)
}

fn resolve_path(
    db: &Connection,
    recipient: &str,
    folder: &str,
    include_publication: bool,
) -> Result<SharedPath, NamespaceError> {
    let owner: String = db
        .query_row(
            "SELECT e.owner_account_id FROM entry e
         JOIN account o ON o.account_id=e.owner_account_id AND o.enabled=1
         JOIN account r ON r.account_id=?2 AND r.enabled=1
         WHERE e.entry_id=?1 AND (EXISTS(
             SELECT 1 FROM direct_grant g
             WHERE g.recipient_account_id=?2 AND g.owner_account_id=e.owner_account_id
         ) OR (?3 AND EXISTS(
             SELECT 1 FROM library_publication p WHERE p.owner_account_id=e.owner_account_id
         )))",
            params![folder, recipient, include_publication],
            |row| row.get(0),
        )
        .optional()
        .map_err(|_| NamespaceError::Sql)?
        .ok_or(NamespaceError::NotFound)?;
    let mut folders = namespace::folder_path(db, &owner, folder)?;
    let depth = folders.len() as i64 - 1;
    let is_published =
        include_publication && library_publication::inherited(db, &owner, &folders)?.is_some();
    if !is_published {
        let mut granted = db.prepare(
            "SELECT 1 FROM direct_grant WHERE root_id=?1 AND recipient_account_id=?2 AND owner_account_id=?3",
        ).map_err(|_| NamespaceError::Sql)?;
        let mut first = None;
        for (index, entry) in folders.iter().enumerate() {
            if granted
                .exists(params![entry.id, recipient, owner])
                .map_err(|_| NamespaceError::Sql)?
            {
                first = Some(index);
                break;
            }
        }
        folders.drain(..first.ok_or(NamespaceError::NotFound)?);
    }
    folders[0].parent_id = None;
    Ok(SharedPath {
        owner,
        folders,
        depth,
    })
}

/// Replacement keeps the old entry in Trash and gives the current file a new entry ID.
pub(crate) fn carry_file_grants(
    tx: &Transaction<'_>,
    owner: &str,
    previous: &str,
    current: &str,
) -> rusqlite::Result<()> {
    tx.execute(
        "INSERT INTO direct_file_bookmark(grant_id,entry_id)
         SELECT grant_id,root_id FROM direct_grant WHERE root_id=?1 AND owner_account_id=?2",
        params![previous, owner],
    )?;
    tx.execute(
        "UPDATE direct_grant SET root_id=?3 WHERE root_id=?1 AND owner_account_id=?2",
        params![previous, owner, current],
    )?;
    Ok(())
}

pub(crate) fn file(
    db: &Connection,
    recipient: &str,
    id: &str,
    grant_id: Option<&str>,
) -> Result<SearchHit, NamespaceError> {
    if let Some(grant_id) = grant_id {
        let selected = SelectedGrant::resolve(db, recipient, grant_id)?;
        if !selected.file_root {
            return read_file(db, id, |owner, parent| {
                if selected.owner != owner {
                    return Err(NamespaceError::NotFound);
                }
                Ok(selected.path(db, parent)?.folders)
            });
        }
        if selected.root != id {
            let bookmarked: bool = db.query_row(
                "SELECT EXISTS(SELECT 1 FROM direct_file_bookmark WHERE entry_id=?1 AND grant_id=?2)",
                params![id, grant_id],
                |row| row.get(0),
            ).map_err(|_| NamespaceError::Sql)?;
            if !bookmarked {
                return Err(NamespaceError::NotFound);
            }
        }
        return read_file(db, &selected.root, |owner, parent| {
            private_file_location(db, owner, parent)
        });
    }

    // A restored entry may have separate access of its own.
    match read_file(db, id, |owner, parent| {
        if has_file_grant(db, recipient, id, owner)? {
            private_file_location(db, owner, parent)
        } else {
            Ok(path(db, recipient, parent)?.folders)
        }
    }) {
        Err(NamespaceError::NotFound) => {}
        result => return result,
    }

    let mut bookmarks = db
        .prepare(
            "SELECT g.root_id FROM direct_file_bookmark b
         JOIN direct_grant g ON g.grant_id=b.grant_id
         JOIN account o ON o.account_id=g.owner_account_id AND o.enabled=1
         JOIN account r ON r.account_id=g.recipient_account_id AND r.enabled=1
         JOIN entry e ON e.entry_id=g.root_id AND e.owner_account_id=g.owner_account_id
         WHERE b.entry_id=?1 AND g.recipient_account_id=?2 ORDER BY b.grant_id",
        )
        .map_err(|_| NamespaceError::Sql)?;
    let candidates = bookmarks
        .query_map(params![id, recipient], |row| row.get::<_, String>(0))
        .map_err(|_| NamespaceError::Sql)?;
    for candidate in candidates {
        match read_file(
            db,
            &candidate.map_err(|_| NamespaceError::Sql)?,
            |owner, parent| private_file_location(db, owner, parent),
        ) {
            Err(NamespaceError::NotFound) => continue,
            result => return result,
        }
    }
    Err(NamespaceError::NotFound)
}

fn read_file(
    db: &Connection,
    id: &str,
    location: impl FnOnce(&str, &str) -> Result<Vec<Entry>, NamespaceError>,
) -> Result<SearchHit, NamespaceError> {
    let (mut entry, owner, size, modified_at) = db.query_row(
        "SELECT e.parent_id,e.original_name,e.generation,e.owner_account_id,r.length,r.committed_at
         FROM entry e LEFT JOIN revision r ON r.revision_id=e.current_revision_id AND e.entry_id=r.entry_id
         WHERE e.entry_id=?1 AND e.kind='file' AND e.state='active'",
        [id],
        |row| {
            let generation: i64 = row.get(2)?;
            Ok((Entry {
                id: id.to_owned(), kind: "file".into(), name: row.get(1)?,
                parent_id: Some(row.get(0)?), generation,
                etag: folder_etag(id, generation as u64),
            }, row.get::<_, String>(3)?, row.get(4)?, row.get(5)?))
        },
    ).optional().map_err(|_| NamespaceError::Sql)?.ok_or(NamespaceError::NotFound)?;
    let parent = entry.parent_id.as_deref().expect("file has a parent");
    let location = location(&owner, parent)?;
    if location.is_empty() {
        entry.parent_id = None;
    }
    Ok(SearchHit {
        entry,
        size,
        modified_at,
        location,
    })
}

fn has_file_grant(
    db: &Connection,
    recipient: &str,
    file: &str,
    owner: &str,
) -> Result<bool, NamespaceError> {
    db.query_row(
        "SELECT EXISTS(
             SELECT 1 FROM direct_grant g
             JOIN account o ON o.account_id=g.owner_account_id AND o.enabled=1
             JOIN account r ON r.account_id=g.recipient_account_id AND r.enabled=1
             WHERE g.root_id=?1 AND g.owner_account_id=?2 AND g.recipient_account_id=?3
         )",
        params![file, owner, recipient],
        |row| row.get(0),
    )
    .map_err(|_| NamespaceError::Sql)
}

/// Check active ancestry without exposing names or IDs above the shared leaf.
fn private_file_location(
    db: &Connection,
    owner: &str,
    parent: &str,
) -> Result<Vec<Entry>, NamespaceError> {
    namespace::folder_path(db, owner, parent)?;
    Ok(Vec::new())
}

#[derive(Serialize)]
struct AudienceGrant {
    id: String,
    handle: String,
    root: String,
    permission: GrantPermission,
    version: i64,
}

#[derive(Serialize)]
pub(crate) struct TreeImpact {
    source: Vec<(String, String)>,
    destination: Vec<(String, String)>,
    previous_grants: Vec<AudienceGrant>,
    destination_grants: Vec<AudienceGrant>,
    carried_grants: Vec<AudienceGrant>,
    pub new_recipients: BTreeSet<String>,
    pub lost_recipients: BTreeSet<String>,
    pub carried_recipients: BTreeSet<String>,
    previous_publication: Option<String>,
    destination_publication: Option<String>,
    pub exposes_to_all: bool,
    pub removes_access_for_all: bool,
    pub new_public_links: Vec<String>,
    #[serde(skip)]
    loses_existing_public_link: bool,
}

impl TreeImpact {
    pub(crate) fn requires_confirmation(&self) -> bool {
        self.exposes_to_all
            || !self.new_public_links.is_empty()
            || !self.new_recipients.is_empty()
            || !self.carried_recipients.is_empty()
    }
}

pub(crate) fn protect_existing_shares(
    db: &Connection,
    owner: &str,
    target: &str,
    now: i64,
) -> Result<(), NamespaceError> {
    // Walk from share roots so a large unshared subtree does not have to be scanned.
    let protected: bool = db.query_row(
        "WITH RECURSIVE shared(entry_id) AS (
             SELECT root_id FROM direct_grant WHERE owner_account_id=?1
             UNION
             SELECT entry_id FROM share_link WHERE owner_account_id=?1 AND expires_at>?3
         ), ancestors(entry_id,parent_id,depth) AS (
             SELECT e.entry_id,e.parent_id,0 FROM shared s JOIN entry e USING(entry_id)
             WHERE e.owner_account_id=?1 AND e.state='active'
             UNION ALL
             SELECT e.entry_id,e.parent_id,a.depth+1 FROM ancestors a JOIN entry e ON e.entry_id=a.parent_id
             WHERE e.owner_account_id=?1 AND e.state='active' AND a.depth<?4 AND a.entry_id<>?2
         ) SELECT EXISTS(SELECT 1 FROM ancestors WHERE entry_id=?2)",
        params![owner, target, now, namespace::MAX_ENTRY_DEPTH],
        |row| row.get(0),
    ).map_err(|_| NamespaceError::Sql)?;
    if protected {
        return Err(NamespaceError::SharingConfirmationRequired);
    }
    Ok(())
}

pub(crate) fn check_move_audience(
    db: &Connection,
    scope: &WriteScope,
    target: &str,
    source: &[Entry],
    destination: &[Entry],
    now: i64,
) -> Result<(), NamespaceError> {
    let owner = &scope.binding.owner;
    protect_existing_shares(db, owner, target, now)?;
    let impact = tree_impact(db, owner, target, source, destination, now)?;
    let loses_named_access = impact.previous_grants.iter().any(|previous| {
        !impact.destination_grants.iter().any(|current| {
            current.handle == previous.handle
                && (current.permission == GrantPermission::Write
                    || previous.permission == GrantPermission::Read)
        })
    });
    if impact.exposes_to_all
        || !impact.new_recipients.is_empty()
        || loses_named_access
        || impact.removes_access_for_all
        || impact.loses_existing_public_link
        || (!scope.allow_public_link_writes && !impact.new_public_links.is_empty())
    {
        return Err(NamespaceError::SharingConfirmationRequired);
    }
    Ok(())
}

pub(crate) fn tree_impact(
    db: &Connection,
    owner: &str,
    entry: &str,
    source: &[Entry],
    destination: &[Entry],
    now: i64,
) -> Result<TreeImpact, NamespaceError> {
    let mut grants = db
        .prepare(
            "SELECT g.grant_id,a.handle,g.root_id,g.permission='write',g.permission_version FROM direct_grant g
         JOIN account a ON a.account_id=g.recipient_account_id AND a.enabled=1
         WHERE g.owner_account_id=?1 AND g.root_id=?2 ORDER BY g.grant_id",
        )
        .map_err(|_| NamespaceError::Sql)?;
    let mut inherited = |path: &[Entry]| -> rusqlite::Result<Vec<AudienceGrant>> {
        let mut result = Vec::new();
        for folder in path {
            let rows = grants.query_map(params![owner, folder.id], audience_grant)?;
            result.extend(rows.collect::<rusqlite::Result<Vec<_>>>()?);
        }
        Ok(result)
    };
    let previous_grants = inherited(source).map_err(|_| NamespaceError::Sql)?;
    let destination_grants = inherited(destination).map_err(|_| NamespaceError::Sql)?;
    let mut carried_grants = Vec::new();
    if !source.is_empty() {
        // Walk up from grants so moving a large private tree does not scan its files.
        carried_grants = db.prepare(
            "WITH RECURSIVE ancestors(grant_id,recipient_account_id,root_id,entry_id,parent_id,depth,writable,version) AS (
                SELECT g.grant_id,g.recipient_account_id,g.root_id,e.entry_id,e.parent_id,0,
                       g.permission='write',g.permission_version
                FROM direct_grant g JOIN entry e ON e.entry_id=g.root_id
                WHERE g.owner_account_id=?1 AND e.state='active'
                UNION ALL
                SELECT p.grant_id,p.recipient_account_id,p.root_id,e.entry_id,e.parent_id,p.depth+1,p.writable,p.version
                FROM ancestors p JOIN entry e ON e.entry_id=p.parent_id
                WHERE e.state='active' AND e.owner_account_id=?1 AND p.depth<?3 AND p.entry_id<>?2
             ) SELECT p.grant_id,a.handle,p.root_id,p.writable,p.version FROM ancestors p
             JOIN account a ON a.account_id=p.recipient_account_id AND a.enabled=1
             WHERE p.entry_id=?2 ORDER BY p.grant_id",
        ).and_then(|mut stmt| {
            stmt.query_map(params![owner, entry, namespace::MAX_ENTRY_DEPTH], audience_grant)?.collect()
        }).map_err(|_| NamespaceError::Sql)?;
    }
    let previous_publication = library_publication::inherited(db, owner, source)?;
    let destination_publication = library_publication::inherited(db, owner, destination)?;
    let exposes_to_all = previous_publication.is_none() && destination_publication.is_some();
    let removes_access_for_all =
        previous_publication.is_some() && destination_publication.is_none();
    let root_recipients = carried_grants.iter().filter(|grant| grant.root == entry);
    let previous: BTreeSet<_> = previous_grants
        .iter()
        .chain(root_recipients.clone())
        .map(|grant| &grant.handle)
        .collect();
    let retained: BTreeSet<_> = destination_grants
        .iter()
        .chain(root_recipients)
        .map(|grant| &grant.handle)
        .collect();
    let new_recipients = destination_grants
        .iter()
        .filter(|grant| previous_publication.is_none() && !previous.contains(&grant.handle))
        .map(|grant| grant.handle.clone())
        .collect();
    let lost_recipients = previous_grants
        .iter()
        .filter(|grant| destination_publication.is_none() && !retained.contains(&grant.handle))
        .map(|grant| grant.handle.clone())
        .collect();
    let carried_recipients = carried_grants
        .iter()
        .map(|grant| grant.handle.clone())
        .collect();
    let location = |path: &[Entry]| {
        path.iter()
            .map(|part| (part.id.clone(), part.name.clone()))
            .collect()
    };
    let previous_links = super::public_links::inherited(db, owner, source, now)?;
    let current_links = super::public_links::inherited(db, owner, destination, now)?;
    let loses_existing_public_link = previous_links.iter().any(|id| !current_links.contains(id));
    let new_public_links = current_links
        .into_iter()
        .filter(|id| !previous_links.contains(id))
        .collect();
    Ok(TreeImpact {
        source: location(source),
        destination: location(destination),
        previous_grants,
        destination_grants,
        carried_grants,
        new_recipients,
        lost_recipients,
        carried_recipients,
        previous_publication,
        destination_publication,
        exposes_to_all,
        removes_access_for_all,
        new_public_links,
        loses_existing_public_link,
    })
}

fn audience_grant(row: &rusqlite::Row<'_>) -> rusqlite::Result<AudienceGrant> {
    Ok(AudienceGrant {
        id: row.get(0)?,
        handle: row.get(1)?,
        root: row.get(2)?,
        permission: GrantPermission::from_write(row.get(3)?),
        version: row.get(4)?,
    })
}
