use crate::trim_js;
use serde::{Deserialize, Serialize};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use url::Url;
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkPreview {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub site_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
}
pub fn parse_previewable_url(text: &str) -> Option<Url> {
    let url = Url::parse(trim_js(text)).ok()?;
    if !["http", "https"].contains(&url.scheme())
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        return None;
    }
    match url.host()? {
        url::Host::Ipv4(a) => {
            if blocked_v4(a) {
                return None;
            }
        }
        url::Host::Ipv6(a) => {
            if blocked_v6(a) {
                return None;
            }
        }
        url::Host::Domain(host) => {
            let host = host.strip_suffix('.').unwrap_or(host);
            if host == "localhost"
                || [
                    ".local",
                    ".localhost",
                    ".localdomain",
                    ".internal",
                    ".lan",
                    ".home.arpa",
                ]
                .iter()
                .any(|s| host.ends_with(s))
                || !host.contains('.')
            {
                return None;
            }
        }
    }
    Some(url)
}
pub fn is_blocked_ip_address(value: &str) -> bool {
    match value.parse::<IpAddr>() {
        Ok(IpAddr::V4(v)) => blocked_v4(v),
        Ok(IpAddr::V6(v)) => blocked_v6(v),
        Err(_) => true,
    }
}
fn blocked_v4(value: Ipv4Addr) -> bool {
    let [a, b, c, _] = value.octets();
    matches!(a, 0 | 10 | 127)
        || a >= 224
        || (a == 100 && b & 0xc0 == 64)
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && ((b == 0 && matches!(c, 0 | 2)) || (b == 88 && c == 99) || b == 168))
        || (a == 198 && (matches!(b, 18 | 19) || (b == 51 && c == 100)))
        || (a == 203 && b == 0 && c == 113)
}
fn blocked_v6(value: Ipv6Addr) -> bool {
    let a = value.segments();
    if value.is_unspecified()
        || value.is_loopback()
        || a[0] & 0xfe00 == 0xfc00
        || matches!(a[0] & 0xffc0, 0xfe80 | 0xfec0)
        || a[0] & 0xff00 == 0xff00
        || (a[0] == 0x2001 && a[1] == 0x0db8)
    {
        return true;
    }
    let embedded = if a[..5].iter().all(|p| *p == 0) && a[5] == 0xffff
        || a[..6].iter().all(|p| *p == 0)
        || a[0] == 0x64 && a[1] == 0xff9b && a[2..6].iter().all(|p| *p == 0)
    {
        Some(6)
    } else if a[0] == 0x2002 {
        Some(1)
    } else {
        None
    };
    embedded.is_some_and(|n| {
        blocked_v4(Ipv4Addr::new(
            (a[n] >> 8) as u8,
            a[n] as u8,
            (a[n + 1] >> 8) as u8,
            a[n + 1] as u8,
        ))
    })
}
pub fn privacy_safe_preview_url(url: &Url) -> Url {
    let sensitive = [
        "token",
        "code",
        "key",
        "sig",
        "signature",
        "otp",
        "reset",
        "verify",
        "verification",
        "magic",
        "auth",
        "session",
        "unsubscribe",
        "confirm",
        "invite",
    ];
    let private = url
        .query_pairs()
        .any(|(k, _)| sensitive.contains(&k.to_lowercase().as_str()))
        || url.path().split('/').any(|s| {
            s.len() >= 24
                && s.bytes().any(|b| b.is_ascii_digit())
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        });
    if private {
        let mut out = url.clone();
        out.set_path("/");
        out.set_query(None);
        out.set_fragment(None);
        out
    } else {
        url.clone()
    }
}
