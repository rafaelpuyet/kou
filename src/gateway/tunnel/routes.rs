//! Route names, target validation and the SNI dispatch table.
use std::collections::BTreeMap;

use super::protocol::{ROOT_ROUTE, is_valid_label};
use super::proxy_protocol::ProxyProtocol;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RouteTarget {
    pub host: String,
    pub port: u16,
    pub proxy_protocol: Option<ProxyProtocol>,
}

pub fn is_valid_route(name: &str) -> bool {
    name == ROOT_ROUTE || is_valid_label(name)
}

/// Validates a `host:port` target the same way the tunnel protocol does.
pub fn parse_target(value: &str) -> Option<(String, u16)> {
    let (host, port_text) = value.rsplit_once(':')?;
    let port = parse_target_port(port_text)?;
    let host = if let Some(inner) = host.strip_prefix('[') {
        inner.strip_suffix(']')?
    } else {
        host
    };
    if host.is_empty()
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b':' | b'_'))
    {
        return None;
    }
    Some((host.to_owned(), port))
}

fn parse_target_port(value: &str) -> Option<u16> {
    if value.is_empty() || value.len() > 5 || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port = value.parse::<u16>().ok()?;
    (port > 0).then_some(port)
}

pub fn resolve_route(
    name: &str,
    target: &str,
    proxy_protocol: Option<&str>,
) -> Result<RouteTarget, String> {
    if !is_valid_route(name) {
        return Err(format!("Invalid route name '{name}'"));
    }
    let Some((host, port)) = parse_target(target) else {
        return Err(format!(
            "Invalid target '{target}' for route '{name}': use host:port"
        ));
    };
    let proxy_protocol = match proxy_protocol {
        None => None,
        Some(value) => Some(ProxyProtocol::parse(value).ok_or_else(|| {
            format!("Invalid proxyProtocol '{value}' for route '{name}': use \"v1\" or \"v2\"")
        })?),
    };
    Ok(RouteTarget {
        host,
        port,
        proxy_protocol,
    })
}

pub type Routes = BTreeMap<String, RouteTarget>;

pub fn root_routes(port: u16) -> Routes {
    let mut routes = Routes::new();
    routes.insert(
        ROOT_ROUTE.to_owned(),
        RouteTarget {
            host: "127.0.0.1".to_owned(),
            port,
            proxy_protocol: None,
        },
    );
    routes
}
