#![allow(clippy::result_large_err)]

use super::{
    AuthState,
    auth::now,
    content::attachment_filename,
    middleware::{SessionCookie, decode_secret, origin_matches, session_cookie},
};
use crate::domain::{
    authz,
    ids::MutationId,
    namespace::{self, NamespaceError},
    upload::validate_id,
};
use axum::{
    Json,
    body::Body,
    extract::{Path, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header},
    response::{Html, IntoResponse, Response},
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::StreamExt;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tokio_util::io::ReaderStream;

mod folder;

pub(super) const DOWNLOAD_SLOTS: usize = 8;
const OWNER_LINK_LIMIT: i64 = 50;
const SECONDS_PER_DAY: i64 = 86_400;
const PUBLIC_HTML_CSP: &str = "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

#[derive(Clone, Copy)]
enum Failure {
    Unauthorized,
    Forbidden,
    EntryMissing,
    InvalidExpiry,
    Missing,
    Limit,
    Unavailable,
    Integrity,
}

impl From<rusqlite::Error> for Failure {
    fn from(_: rusqlite::Error) -> Self {
        Self::Unavailable
    }
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        let (status, code) = match self {
            Self::Unauthorized => (StatusCode::UNAUTHORIZED, "authentication_required"),
            Self::Forbidden => (StatusCode::FORBIDDEN, "forbidden"),
            Self::EntryMissing => (StatusCode::NOT_FOUND, "entry_not_found"),
            Self::InvalidExpiry => (StatusCode::BAD_REQUEST, "invalid_share_expiry"),
            Self::Missing => (StatusCode::NOT_FOUND, "share_not_found"),
            Self::Limit => (StatusCode::CONFLICT, "share_link_limit"),
            Self::Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "share_unavailable"),
            Self::Integrity => (StatusCode::INTERNAL_SERVER_ERROR, "content_integrity_error"),
        };
        secured((status, Json(serde_json::json!({ "code": code }))).into_response())
    }
}

fn secured(mut response: Response) -> Response {
    for (name, value) in [
        (header::CACHE_CONTROL, "no-store"),
        (header::REFERRER_POLICY, "no-referrer"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
    ] {
        response
            .headers_mut()
            .insert(name, HeaderValue::from_static(value));
    }
    response
}

fn owner(db: &Connection, cookie: &SessionCookie, time: i64) -> Result<String, Failure> {
    authz::validate_session(db, &cookie.session_id, &cookie.secret, time)
        .map(|(id, _, _)| id)
        .ok_or(Failure::Unauthorized)
}

fn write_credentials(
    state: &AuthState,
    headers: &HeaderMap,
) -> Result<(SessionCookie, [u8; 32]), Failure> {
    let cookie = session_cookie(headers).ok_or(Failure::Unauthorized)?;
    if !origin_matches(headers, &state.origin) {
        return Err(Failure::Forbidden);
    }
    let csrf = headers
        .get("x-csrf-token")
        .and_then(|value| value.to_str().ok())
        .and_then(decode_secret)
        .ok_or(Failure::Forbidden)?;
    Ok((cookie, csrf))
}

fn authorize_write(
    db: &Connection,
    cookie: &SessionCookie,
    csrf: &[u8; 32],
    time: i64,
) -> Result<String, Failure> {
    let account = owner(db, cookie, time)?;
    if !authz::csrf_matches(db, &cookie.session_id, csrf) {
        return Err(Failure::Forbidden);
    }
    Ok(account)
}

fn require_live_parent(
    db: &Connection,
    account: &str,
    parent: &str,
    missing: Failure,
) -> Result<(), Failure> {
    namespace::folder_path(db, account, parent)
        .map(|_| ())
        .map_err(|error| match error {
            NamespaceError::NotFound => missing,
            _ => Failure::Unavailable,
        })
}

fn default_expiry_days() -> u8 {
    7
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateLink {
    entry_id: String,
    #[serde(default = "default_expiry_days")]
    expiry_days: u8,
}

#[derive(Serialize)]
struct Link {
    id: String,
    entry_id: String,
    name: String,
    kind: String,
    created_at: i64,
    expires_at: i64,
}

#[derive(Serialize)]
struct CreatedLink {
    #[serde(flatten)]
    link: Link,
    url: String,
}

pub async fn create(
    State(state): State<AuthState>,
    headers: HeaderMap,
    Json(input): Json<CreateLink>,
) -> Response {
    match create_link(state, headers, input).await {
        Ok(link) => secured((StatusCode::CREATED, Json(link)).into_response()),
        Err(failure) => failure.into_response(),
    }
}

async fn create_link(
    state: AuthState,
    headers: HeaderMap,
    input: CreateLink,
) -> Result<CreatedLink, Failure> {
    let (cookie, csrf) = write_credentials(&state, &headers)?;
    let CreateLink {
        entry_id,
        expiry_days,
    } = input;
    if !matches!(expiry_days, 1 | 7 | 30) {
        return Err(Failure::InvalidExpiry);
    }
    validate_id(&entry_id).map_err(|_| Failure::EntryMissing)?;
    let mut token = [0u8; 32];
    getrandom::fill(&mut token).map_err(|_| Failure::Unavailable)?;
    let verifier = authz::verifier(&token);
    let id = MutationId::generate().map_err(|_| Failure::Unavailable)?;
    let link = state.workers.transact_result(move |db| {
        let time = now();
        let account = authorize_write(db, &cookie, &csrf, time)?;
        let (name, kind, revision, parent): (String, String, Option<String>, Option<String>) = db.query_row(
            "SELECT coalesce(e.library_name,e.original_name),e.kind,r.revision_id,e.parent_id
             FROM entry e
             LEFT JOIN revision r ON r.revision_id=e.current_revision_id AND r.entry_id=e.entry_id
             LEFT JOIN blob b ON b.blob_id=r.blob_id AND b.lifecycle='live'
             WHERE e.entry_id=?1 AND e.owner_account_id=?2 AND e.state='active'
             AND (e.kind='folder' OR (e.kind='file' AND b.blob_id IS NOT NULL))",
            params![entry_id, account],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        ).optional()?.ok_or(Failure::EntryMissing)?;
        if kind == "folder" {
            require_live_parent(db, &account, &entry_id, Failure::EntryMissing)?;
        } else {
            require_live_parent(db, &account, parent.as_deref().ok_or(Failure::EntryMissing)?, Failure::EntryMissing)?;
        }
        // Use short, indexed cleanup batches so old links cannot stall storage writes.
        db.execute(
            "DELETE FROM share_link WHERE share_id IN (
                SELECT share_id FROM share_link WHERE expires_at<=?1 ORDER BY expires_at LIMIT 50
            )",
            [time],
        )?;
        let active: i64 = db.query_row(
            "SELECT count(*) FROM share_link WHERE owner_account_id=?1 AND expires_at>?2",
            params![account, time],
            |row| row.get(0),
        )?;
        if active >= OWNER_LINK_LIMIT {
            return Err(Failure::Limit);
        }
        let expires_at = time + i64::from(expiry_days) * SECONDS_PER_DAY;
        db.execute(
            "INSERT INTO share_link(share_id,verifier,owner_account_id,entry_id,revision_id,created_at,expires_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7)",
            params![id.as_str(), verifier.as_slice(), account, entry_id, revision, time, expires_at],
        )?;
        Ok(Link { id: id.as_str().to_owned(), entry_id, name, kind, created_at: time, expires_at })
    }).await.map_err(|_| Failure::Unavailable)??;
    let suffix = if link.kind == "folder" { "/browse" } else { "" };
    Ok(CreatedLink {
        link,
        url: format!(
            "{}/share/{}{suffix}",
            state.origin,
            URL_SAFE_NO_PAD.encode(token)
        ),
    })
}

pub async fn list(State(state): State<AuthState>, headers: HeaderMap) -> Response {
    let Some(cookie) = session_cookie(&headers) else {
        return Failure::Unauthorized.into_response();
    };
    let result = state
        .workers
        .read(move |db| {
            let snapshot = db.unchecked_transaction()?;
            let time = now();
            let account = match owner(&snapshot, &cookie, time) {
                Ok(account) => account,
                Err(failure) => return Ok(Err(failure)),
            };
            let rows = {
                let mut statement = snapshot.prepare(
                    "SELECT s.share_id,s.entry_id,coalesce(e.library_name,e.original_name),e.kind,s.created_at,s.expires_at
                 FROM share_link s JOIN entry e ON e.entry_id=s.entry_id
                 AND e.owner_account_id=s.owner_account_id
                 AND ((e.kind='folder' AND s.revision_id IS NULL)
                      OR (e.kind='file' AND e.current_revision_id=s.revision_id))
                 WHERE s.owner_account_id=?1 AND s.expires_at>?2 AND e.state='active'
                 ORDER BY s.created_at DESC,s.share_id",
                )?;
                statement
                    .query_map(params![account, time], |row| {
                        Ok(Link {
                            id: row.get(0)?,
                            entry_id: row.get(1)?,
                            name: row.get(2)?,
                            kind: row.get(3)?,
                            created_at: row.get(4)?,
                            expires_at: row.get(5)?,
                        })
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?
            };
            snapshot.commit()?;
            Ok(Ok(rows))
        })
        .await;
    match result {
        Ok(Ok(links)) => secured(Json(links).into_response()),
        Ok(Err(failure)) => failure.into_response(),
        Err(_) => Failure::Unavailable.into_response(),
    }
}

pub async fn revoke(
    State(state): State<AuthState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let (cookie, csrf) = match write_credentials(&state, &headers) {
        Ok(credentials) => credentials,
        Err(failure) => return failure.into_response(),
    };
    if validate_id(&id).is_err() {
        return Failure::Missing.into_response();
    }
    let result = state
        .workers
        .transact_result(move |db| {
            let account = authorize_write(db, &cookie, &csrf, now())?;
            // A repeated revoke has the same outcome and reveals no other owner's records.
            db.execute(
                "DELETE FROM share_link WHERE share_id=?1 AND owner_account_id=?2",
                params![id, account],
            )?;
            Ok(())
        })
        .await;
    match result {
        Ok(Ok(())) => secured(StatusCode::NO_CONTENT.into_response()),
        Ok(Err(failure)) => Failure::into_response(failure),
        Err(_) => Failure::Unavailable.into_response(),
    }
}

struct Download {
    name: String,
    blob_id: String,
    length: u64,
    digest: [u8; 32],
}

impl Download {
    fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            name: row.get(0)?,
            blob_id: row.get(1)?,
            length: u64::try_from(row.get::<_, i64>(2)?)
                .map_err(|_| rusqlite::Error::InvalidQuery)?,
            digest: row
                .get::<_, Vec<u8>>(3)?
                .try_into()
                .map_err(|_| rusqlite::Error::InvalidQuery)?,
        })
    }
}

fn resolve(db: &Connection, verifier: [u8; 32]) -> Result<Download, Failure> {
    let snapshot = db.unchecked_transaction()?;
    let (download, account, parent) = snapshot
        .query_row(
            "SELECT e.original_name,b.blob_id,b.length,b.sha256,s.owner_account_id,e.parent_id
         FROM share_link s
         JOIN account a ON a.account_id=s.owner_account_id AND a.enabled=1
         JOIN entry e ON e.entry_id=s.entry_id AND e.owner_account_id=s.owner_account_id
         JOIN revision r ON r.revision_id=s.revision_id AND r.entry_id=e.entry_id
         JOIN blob b ON b.blob_id=r.blob_id AND b.lifecycle='live'
         WHERE s.verifier=?1 AND s.expires_at>?2 AND e.kind='file'
         AND e.state='active' AND e.current_revision_id=s.revision_id",
            params![verifier.as_slice(), now()],
            |row| {
                Ok((
                    Download::from_row(row)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                ))
            },
        )
        .optional()?
        .ok_or(Failure::Missing)?;
    require_live_parent(&snapshot, &account, &parent, Failure::Missing)?;
    snapshot.commit()?;
    Ok(download)
}

pub async fn missing(method: Method, headers: HeaderMap) -> Response {
    if method == Method::GET && accepts_html(&headers) {
        unavailable_page()
    } else {
        Failure::Missing.into_response()
    }
}

fn accepts_html(headers: &HeaderMap) -> bool {
    let mut html = None;
    let mut json = None;
    let mut wildcard = None;
    let mut supplied = false;
    for line in headers
        .get_all(header::ACCEPT)
        .iter()
        .filter_map(|value| value.to_str().ok())
    {
        supplied = true;
        for item in line.split(',') {
            let mut parts = item.trim().split(';');
            let media_type = parts.next().unwrap_or_default().trim();
            let quality = parts.fold(1000, |quality, parameter| {
                let Some((key, value)) = parameter.trim().split_once('=') else {
                    return quality;
                };
                if !key.trim().eq_ignore_ascii_case("q") {
                    return quality;
                }
                parse_quality(value.trim()).unwrap_or(0).min(quality)
            });
            let slot = if media_type.eq_ignore_ascii_case("text/html") {
                &mut html
            } else if media_type.eq_ignore_ascii_case("application/json") {
                &mut json
            } else if media_type == "*/*" {
                &mut wildcard
            } else {
                continue;
            };
            *slot = Some(slot.map_or(quality, |previous: u16| previous.min(quality)));
        }
    }
    if !supplied || (html.is_none() && json.is_none() && wildcard.is_some()) {
        return false;
    }
    let html = html.or(wildcard).unwrap_or(0);
    let json = json.or(wildcard).unwrap_or(0);
    html > 0 && html > json
}

fn parse_quality(value: &str) -> Option<u16> {
    let value = value.parse::<f32>().ok()?;
    (value.is_finite() && (0.0..=1.0).contains(&value)).then_some((value * 1000.0) as u16)
}

fn unavailable_page() -> Response {
    let html = r#"<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Link unavailable · Sylux</title><link rel="stylesheet" href="/public-folder.css">
</head><body><main><p class="context">Shared link</p><h1>Link unavailable</h1>
<p>This link may have expired, been removed, or be incorrect.</p></main></body></html>"#;
    public_html(StatusCode::NOT_FOUND, html)
}

fn public_html(status: StatusCode, html: impl Into<String>) -> Response {
    let mut response = secured((status, Html(html.into())).into_response());
    response.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(PUBLIC_HTML_CSP),
    );
    response
}

fn escape(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&#39;"),
            _ => escaped.push(ch),
        }
    }
    escaped
}

fn file_size(length: u64) -> String {
    let mut value = length as f64;
    let mut unit = "B";
    for next in ["KB", "MB", "GB", "TB"] {
        if value < 1024.0 {
            break;
        }
        value /= 1024.0;
        unit = next;
    }
    let rounded = format!("{value:.1}");
    format!("{} {unit}", rounded.trim_end_matches(".0"))
}

async fn file_page(
    state: AuthState,
    encoded: &str,
    verifier: [u8; 32],
    is_browser: bool,
) -> Response {
    let download = match state
        .workers
        .read(move |db| Ok(resolve(db, verifier)))
        .await
    {
        Ok(Ok(download)) => download,
        Ok(Err(Failure::Missing)) => return missing_for_browser(is_browser),
        Ok(Err(failure)) => return failure.into_response(),
        Err(_) => return Failure::Unavailable.into_response(),
    };
    let name = escape(&download.name);
    let size = file_size(download.length);
    public_html(
        StatusCode::OK,
        format!(
            r#"<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Shared file · Sylux</title><link rel="stylesheet" href="/public-folder.css">
</head><body><main class="shared-file"><p class="context">Shared file</p>
<h1><bdi>{name}</bdi></h1><p class="file-size">{size}</p>
<a class="file-download" href="/share/{encoded}" download>Download</a></main></body></html>"#
        ),
    )
}

fn missing_for_browser(is_browser: bool) -> Response {
    if is_browser {
        unavailable_page()
    } else {
        Failure::Missing.into_response()
    }
}

pub async fn public(
    State(state): State<AuthState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    let is_browser = accepts_html(&headers);
    if method != Method::GET {
        return secured((StatusCode::METHOD_NOT_ALLOWED, [(header::ALLOW, "GET")]).into_response());
    }
    let Some(path) = uri.path().strip_prefix("/share/") else {
        return missing_for_browser(is_browser);
    };
    let mut segments = path.split('/');
    let Some((encoded, token)) = segments
        .next()
        .and_then(|value| decode_secret(value).map(|token| (value, token)))
    else {
        return missing_for_browser(is_browser);
    };
    let verifier = authz::verifier(&token);
    match (segments.next(), segments.next(), segments.next()) {
        (None, None, None) => download(state, verifier, None, is_browser).await,
        (Some("view"), None, None) if uri.query().is_none() => {
            file_page(state, encoded, verifier, is_browser).await
        }
        (Some("browse"), None, None) => {
            folder::browse(state, encoded, verifier, None, uri.query(), is_browser).await
        }
        (Some("folders"), Some(id), None) if validate_id(id).is_ok() => {
            folder::browse(
                state,
                encoded,
                verifier,
                Some(id.to_owned()),
                uri.query(),
                is_browser,
            )
            .await
        }
        (Some("files"), Some(id), None) if validate_id(id).is_ok() => {
            download(state, verifier, Some(id.to_owned()), is_browser).await
        }
        _ => missing_for_browser(is_browser),
    }
}

async fn download(
    state: AuthState,
    verifier: [u8; 32],
    entry: Option<String>,
    is_browser: bool,
) -> Response {
    let Ok(permit) = Arc::clone(&state.share_downloads).try_acquire_owned() else {
        return secured(
            (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "1")]).into_response(),
        );
    };
    let (reference, permit) = match state
        .workers
        .read(move |db| {
            let reference = match entry {
                Some(id) => folder::download(db, verifier, &id),
                None => resolve(db, verifier),
            };
            Ok(reference.map(|reference| (reference, permit)))
        })
        .await
    {
        Ok(Ok(resolved)) => resolved,
        Ok(Err(Failure::Missing)) => return missing_for_browser(is_browser),
        Ok(Err(failure)) => return failure.into_response(),
        Err(_) => return Failure::Unavailable.into_response(),
    };
    let Some(storage) = state.storage else {
        return Failure::Unavailable.into_response();
    };
    let Download {
        name,
        blob_id,
        length,
        digest,
    } = reference;
    let opened = tokio::task::spawn_blocking(move || {
        let file = storage.payloads.open_verified(&blob_id, length, digest)?;
        Ok::<_, crate::persistence::payload::PayloadError>((file, permit))
    })
    .await;
    let (file, permit) = match opened {
        Ok(Ok(opened)) => opened,
        _ => return Failure::Integrity.into_response(),
    };
    let body = Body::from_stream(ReaderStream::new(tokio::fs::File::from_std(file.file)).map(
        move |chunk| {
            let _hold = &permit;
            chunk
        },
    ));
    secured(
        (
            [
                (header::CONTENT_TYPE, "application/octet-stream".to_owned()),
                (header::CONTENT_DISPOSITION, attachment_filename(&name)),
                (header::CONTENT_LENGTH, length.to_string()),
            ],
            body,
        )
            .into_response(),
    )
}
