//! Direct sharing on live entries in an owner's listing.

use std::collections::HashMap;

use rusqlite::{Connection, params};
use serde::Serialize;

#[derive(Clone, Copy, Debug, Serialize)]
pub(crate) struct SharingStatus {
    pub named: bool,
    pub public_link_expires_at: Option<i64>,
}

pub(crate) fn for_entries<'a>(
    db: &Connection,
    owner: &str,
    ids: impl IntoIterator<Item = &'a str>,
    at: i64,
) -> rusqlite::Result<HashMap<String, SharingStatus>> {
    let ids: Vec<_> = ids.into_iter().collect();
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let ids = serde_json::to_string(&ids).map_err(|_| rusqlite::Error::InvalidQuery)?;
    // Drive both probes from the selected page, after sorting and cursor validation.
    let mut statement = db.prepare(
        "SELECT e.entry_id,
                EXISTS (
                    SELECT 1 FROM direct_grant g
                    CROSS JOIN account a ON a.account_id=g.recipient_account_id AND a.enabled=1
                    WHERE g.owner_account_id=e.owner_account_id AND g.root_id=e.entry_id
                ),
                (SELECT max(s.expires_at) FROM share_link s INDEXED BY share_link_entry
                 WHERE s.entry_id=e.entry_id AND s.owner_account_id=e.owner_account_id
                   AND s.expires_at>?3
                   AND ((e.kind='folder' AND s.revision_id IS NULL)
                        OR (e.kind='file' AND s.revision_id=e.current_revision_id)))
         FROM json_each(?1) page
         CROSS JOIN entry e ON e.entry_id=page.value
         WHERE e.owner_account_id=?2 AND e.state='active'",
    )?;
    statement
        .query_map(params![ids, owner, at], |row| {
            Ok((
                row.get(0)?,
                SharingStatus {
                    named: row.get(1)?,
                    public_link_expires_at: row.get(2)?,
                },
            ))
        })?
        .collect()
}
