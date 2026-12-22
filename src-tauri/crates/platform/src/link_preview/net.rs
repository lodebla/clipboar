use super::{HostResolver, PreviewBody, PreviewNetwork, PreviewRequest, PreviewResponse};
use async_trait::async_trait;
use desktop_contracts::{DesktopError, DesktopResult};
use reqwest::{
    Client,
    dns::{Name, Resolve, Resolving},
    header::{ACCEPT, CACHE_CONTROL, CONTENT_TYPE, PRAGMA},
    redirect::Policy,
};
use std::{
    net::{IpAddr, SocketAddr},
    sync::Arc,
};
use url::Host;

#[derive(Clone, Copy, Debug, Default)]
pub struct SystemResolver;

#[async_trait]
impl HostResolver for SystemResolver {
    async fn resolve(&self, host: &str) -> DesktopResult<Vec<IpAddr>> {
        tokio::net::lookup_host((host, 0))
            .await
            .map(|addresses| addresses.map(|address| address.ip()).collect())
            .map_err(|_| {
                DesktopError::new(
                    "LINK_PREVIEW_DNS_FAILED",
                    "Link preview host could not be resolved",
                )
            })
    }
}

/// Stateless request adapter. The service validates *every* DNS answer before
/// handing over `PreviewRequest::addresses`. A fresh client prevents any cookie,
/// authentication, cache or pooled-connection state crossing request boundaries.
#[derive(Clone, Copy, Debug, Default)]
pub struct PinnedHttpNetwork;

#[async_trait]
impl PreviewNetwork for PinnedHttpNetwork {
    async fn get(&self, request: PreviewRequest) -> DesktopResult<PreviewResponse> {
        if request.addresses.is_empty()
            || !matches!(request.url.scheme(), "http" | "https")
            || !request.url.username().is_empty()
            || request.url.password().is_some()
        {
            return Err(network_error());
        }
        let port = request
            .url
            .port_or_known_default()
            .ok_or_else(network_error)?;
        let mut builder = Client::builder()
            .use_rustls_tls()
            .redirect(Policy::none())
            .no_proxy()
            .referer(false)
            .timeout(request.timeout)
            .pool_max_idle_per_host(0)
            // Overrides below are the only permitted source of DNS answers.
            .dns_resolver(Arc::new(NoDns));
        match request.url.host().ok_or_else(network_error)? {
            Host::Domain(host) => {
                let addresses: Vec<_> = request
                    .addresses
                    .iter()
                    .map(|ip| SocketAddr::new(*ip, port))
                    .collect();
                builder = builder.resolve_to_addrs(host, &addresses);
            }
            Host::Ipv4(ip) if request.addresses.contains(&IpAddr::V4(ip)) => {}
            Host::Ipv6(ip) if request.addresses.contains(&IpAddr::V6(ip)) => {}
            _ => return Err(network_error()),
        }
        let client = builder.build().map_err(|_| network_error())?;
        let response = client
            .get(request.url)
            .header(ACCEPT, request.accept)
            .header(CACHE_CONTROL, "no-store")
            .header(PRAGMA, "no-cache")
            .send()
            .await
            .map_err(|_| network_error())?;
        let status = response.status().as_u16();
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|header| header.to_str().ok())
            .map(str::to_owned);
        let final_url = Some(response.url().to_string());
        // Fetch has null bodies for these response statuses.
        let body: Option<Box<dyn PreviewBody>> = if matches!(status, 204 | 205 | 304) {
            None
        } else {
            Some(Box::new(HttpBody(response)))
        };
        Ok(PreviewResponse {
            status,
            content_type,
            final_url,
            body,
        })
    }

    fn clear_session(&self) -> DesktopResult<()> {
        // No cookie jar, cache, shared client or idle connection pool exists.
        Ok(())
    }
}

struct HttpBody(reqwest::Response);

#[async_trait]
impl PreviewBody for HttpBody {
    async fn read_chunk(
        &mut self,
        output: &mut Vec<u8>,
        remaining: usize,
    ) -> DesktopResult<Option<usize>> {
        let Some(chunk) = self.0.chunk().await.map_err(|_| network_error())? else {
            return Ok(None);
        };
        output.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
        Ok(Some(chunk.len()))
    }
}

/// A pin mismatch must never fall through to a second system DNS lookup.
struct NoDns;
impl Resolve for NoDns {
    fn resolve(&self, _name: Name) -> Resolving {
        Box::pin(async { Err(std::io::Error::other("Unpinned link preview host").into()) })
    }
}

fn network_error() -> DesktopError {
    // reqwest errors include URLs; never copy a sensitive source URL into logs.
    DesktopError::new(
        "LINK_PREVIEW_NETWORK_FAILED",
        "Link preview network request failed",
    )
}
