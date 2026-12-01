use axum::{
    body::Body,
    http::{HeaderMap, Request, Response, StatusCode, header},
};

struct Asset {
    name: &'static str,
    identity: &'static [u8],
    mime: &'static str,
    gzip: Option<&'static [u8]>,
}

include!(concat!(env!("OUT_DIR"), "/web_assets.rs"));

pub async fn serve(request: Request<Body>) -> Response<Body> {
    let path = request.uri().path();
    let key = match path {
        "/" => "index.html",
        _ => path.strip_prefix('/').unwrap_or(path),
    };
    let Some(asset) = WEB_ASSETS.iter().find(|asset| asset.name == key) else {
        return Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Body::empty())
            .expect("valid not-found response");
    };
    let mut response = Response::builder().header(header::CONTENT_TYPE, asset.mime);
    let mut bytes = asset.identity;
    if let Some(gzip) = asset.gzip {
        response = response.header(header::VARY, "Accept-Encoding");
        match asset_encoding(request.headers()) {
            Some(Encoding::Gzip) => {
                response = response.header(header::CONTENT_ENCODING, "gzip");
                bytes = gzip;
            }
            Some(Encoding::Identity) => {}
            None => {
                return Response::builder()
                    .status(StatusCode::NOT_ACCEPTABLE)
                    .header(header::VARY, "Accept-Encoding")
                    .header(header::CACHE_CONTROL, "no-store")
                    .body(Body::empty())
                    .expect("valid negotiation failure response");
            }
        }
        response = response
            .header(header::CACHE_CONTROL, "public, max-age=31536000, immutable")
            .header(header::CONTENT_LENGTH, bytes.len());
    }
    response
        .body(Body::from(bytes))
        .expect("valid static asset response")
}

#[derive(Debug, PartialEq, Eq)]
enum Encoding {
    Gzip,
    Identity,
}

fn asset_encoding(headers: &HeaderMap) -> Option<Encoding> {
    let mut gzip = None;
    let mut identity = None;
    let mut wildcard = None;
    for member in headers
        .get_all(header::ACCEPT_ENCODING)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|line| line.split(','))
    {
        let (coding, weight) = member.split_once(';').unwrap_or((member, "q=1"));
        let coding = coding.trim();
        let slot = if coding.eq_ignore_ascii_case("gzip") {
            &mut gzip
        } else if coding.eq_ignore_ascii_case("identity") {
            &mut identity
        } else if coding == "*" {
            &mut wildcard
        } else {
            continue;
        };
        // A malformed or duplicate preference must not override an explicit refusal.
        let weight = quality(weight.trim()).unwrap_or(0);
        *slot = Some(slot.map_or(weight, |previous: u16| previous.min(weight)));
    }
    let gzip = gzip.or(wildcard).unwrap_or(0);
    // Without an explicit preference, identity is the fallback unless *;q=0 excludes it.
    if gzip > 0 && gzip >= identity.unwrap_or(0) {
        Some(Encoding::Gzip)
    } else if identity.map_or(wildcard != Some(0), |weight| weight > 0) {
        Some(Encoding::Identity)
    } else {
        None
    }
}

fn quality(parameter: &str) -> Option<u16> {
    let q = parameter
        .strip_prefix("q=")
        .or_else(|| parameter.strip_prefix("Q="))?;
    let (whole, fraction) = q.split_once('.').unwrap_or((q, ""));
    match whole {
        "0" if fraction.len() <= 3 && fraction.bytes().all(|byte| byte.is_ascii_digit()) => Some(
            fraction
                .bytes()
                .zip([100, 10, 1])
                .map(|(digit, place)| u16::from(digit - b'0') * place)
                .sum(),
        ),
        "1" if fraction.len() <= 3 && fraction.bytes().all(|byte| byte == b'0') => Some(1000),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::read::GzDecoder;
    use http_body_util::BodyExt;
    use std::io::Read;

    #[tokio::test]
    async fn serves_index_with_html_content_type() {
        let request = Request::builder()
            .uri("/")
            .header(header::ACCEPT_ENCODING, "gzip")
            .body(Body::empty())
            .unwrap();
        let response = serve(request).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::CONTENT_TYPE],
            "text/html; charset=utf-8"
        );
        for header in [
            header::CONTENT_ENCODING,
            header::VARY,
            header::CACHE_CONTROL,
        ] {
            assert!(!response.headers().contains_key(header));
        }
    }

    #[test]
    fn negotiates_multiple_lines_weights_and_fallbacks() {
        use Encoding::{Gzip, Identity};
        for (offer, expected) in [
            (&[][..], Some(Identity)),
            (&[""], Some(Identity)),
            (&["br, zstd"], Some(Identity)),
            (&["br", "GZIP; q=0.625"], Some(Gzip)),
            (&["gzip;q=0", "*;q=1"], Some(Identity)),
            (&["gzip;q=1", "gzip;q=0"], Some(Identity)),
            (&["gzip;q=1.1, *"], Some(Identity)),
            (&["gzip;q=0.1251"], Some(Identity)),
            (&["gzip;q=0.125, identity;q=0.5"], Some(Identity)),
            (&["gzip, identity"], Some(Gzip)),
            (&["identity;q=0, *"], Some(Gzip)),
            (&["gzip, *;q=0"], Some(Gzip)),
            (&["gzip;q=0, identity;q=0"], None),
            (&["*;q=0"], None),
        ] {
            let mut headers = HeaderMap::new();
            for line in offer {
                headers.append(header::ACCEPT_ENCODING, line.parse().unwrap());
            }
            assert_eq!(asset_encoding(&headers), expected, "{offer:?}");
        }
    }

    #[tokio::test]
    async fn embedded_bundles_keep_mime_and_cache_across_representations() {
        for mime in ["text/javascript; charset=utf-8", "text/css; charset=utf-8"] {
            let asset = WEB_ASSETS
                .iter()
                .find(|asset| asset.name.starts_with("assets/index-") && asset.mime == mime)
                .expect("main asset from npm run build");
            for (offer, encoding) in [("gzip, br", Some("gzip")), ("gzip;q=0", None)] {
                let response = serve(
                    Request::builder()
                        .uri(format!("/{}", asset.name))
                        .header(header::ACCEPT_ENCODING, offer)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await;
                let (parts, body) = response.into_parts();
                assert_eq!(parts.status, StatusCode::OK);
                assert_eq!(parts.headers[header::CONTENT_TYPE], mime);
                assert_eq!(parts.headers[header::VARY], "Accept-Encoding");
                assert_eq!(
                    parts.headers[header::CACHE_CONTROL],
                    "public, max-age=31536000, immutable"
                );
                assert_eq!(
                    parts
                        .headers
                        .get(header::CONTENT_ENCODING)
                        .map(|value| value.to_str().unwrap()),
                    encoding,
                );
                let raw = body.collect().await.unwrap().to_bytes();
                assert_eq!(parts.headers[header::CONTENT_LENGTH], raw.len().to_string());
                if encoding.is_some() {
                    assert!(raw.len() < asset.identity.len());
                    let mut decoded = Vec::new();
                    GzDecoder::new(raw.as_ref())
                        .read_to_end(&mut decoded)
                        .unwrap();
                    assert_eq!(decoded, asset.identity);
                } else {
                    assert_eq!(raw.as_ref(), asset.identity);
                }
            }

            let response = serve(
                Request::builder()
                    .uri(format!("/{}", asset.name))
                    .header(header::ACCEPT_ENCODING, "*;q=0")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await;
            assert_eq!(response.status(), StatusCode::NOT_ACCEPTABLE);
            assert_eq!(response.headers()[header::VARY], "Accept-Encoding");
            assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        }
    }

    #[tokio::test]
    async fn missing_asset_returns_not_found() {
        let request = Request::builder()
            .uri("/missing.js")
            .body(Body::empty())
            .unwrap();
        assert_eq!(serve(request).await.status(), StatusCode::NOT_FOUND);
    }
}
