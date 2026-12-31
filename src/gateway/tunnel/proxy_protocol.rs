//! PROXY protocol v1 and v2 headers for routes that ask for them.
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxyProtocol {
    V1,
    V2,
}

impl ProxyProtocol {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim() {
            "v1" => Some(Self::V1),
            "v2" => Some(Self::V2),
            _ => None,
        }
    }
}

const PUBLIC_PORT: u16 = 443;
const V2_SIGNATURE: [u8; 12] = [
    0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a,
];

struct Peer {
    address: IpAddr,
    port: u16,
}

fn parse_ipv4(value: &str) -> Option<Ipv4Addr> {
    let parts: Vec<&str> = value.split('.').collect();
    if parts.len() != 4 {
        return None;
    }
    let mut octets = [0u8; 4];
    for (index, part) in parts.iter().enumerate() {
        if part.is_empty()
            || part.len() > 3
            || !part.chars().all(|ch| ch.is_ascii_digit())
            || (part.len() > 1 && part.starts_with('0'))
        {
            return None;
        }
        octets[index] = part.parse::<u8>().ok()?;
    }
    Some(Ipv4Addr::from(octets))
}

fn parse_ipv6(value: &str) -> Option<Ipv6Addr> {
    // Rust's parser accepts uppercase and compressed forms; reject brackets and zones.
    if value.is_empty()
        || value.contains('%')
        || !value
            .chars()
            .all(|ch| ch.is_ascii_hexdigit() || ch == ':' || ch == '.')
    {
        return None;
    }
    value.parse::<Ipv6Addr>().ok()
}

fn parse_ip(value: &str) -> Option<IpAddr> {
    if let Some(ipv4) = parse_ipv4(value) {
        return Some(IpAddr::V4(ipv4));
    }
    parse_ipv6(value).map(IpAddr::V6)
}

fn parse_peer(peer: &str) -> Option<Peer> {
    if let Some(address) = parse_ip(peer) {
        return Some(Peer { address, port: 0 });
    }
    if let Some(rest) = peer.strip_prefix('[') {
        let close = rest.find("]:")?;
        let address = parse_ipv6(&rest[..close])?;
        let port = parse_port(&rest[close + 2..])?;
        return Some(Peer {
            address: IpAddr::V6(address),
            port,
        });
    }
    let (address, port) = peer.rsplit_once(':')?;
    let ipv4 = parse_ipv4(address)?;
    let port = parse_port(port)?;
    Some(Peer {
        address: IpAddr::V4(ipv4),
        port,
    })
}

fn parse_port(value: &str) -> Option<u16> {
    if value.is_empty() || value.len() > 5 || !value.chars().all(|ch| ch.is_ascii_digit()) {
        return None;
    }
    value.parse::<u16>().ok()
}

fn format_address(address: IpAddr) -> String {
    match address {
        IpAddr::V4(ip) => ip.to_string(),
        IpAddr::V6(ip) => ip.to_string(),
    }
}

fn ipv4_mapped(address: IpAddr) -> IpAddr {
    match address {
        IpAddr::V6(ip) => match ip.to_ipv4_mapped() {
            Some(v4) => IpAddr::V4(v4),
            None => IpAddr::V6(ip),
        },
        other => other,
    }
}

/// The header written to a route target before any payload.
pub fn header(protocol: ProxyProtocol, peer: &str, sni: &str) -> Vec<u8> {
    let source = parse_peer(peer).map(|peer| Peer {
        address: ipv4_mapped(peer.address),
        port: peer.port,
    });
    match protocol {
        ProxyProtocol::V1 => v1(source.as_ref()),
        ProxyProtocol::V2 => v2(source.as_ref(), sni),
    }
}

fn v1(source: Option<&Peer>) -> Vec<u8> {
    let Some(source) = source else {
        return b"PROXY UNKNOWN\r\n".to_vec();
    };
    let (protocol, destination) = match source.address {
        IpAddr::V4(_) => ("TCP4", "0.0.0.0"),
        IpAddr::V6(_) => ("TCP6", "::"),
    };
    format!(
        "PROXY {protocol} {} {destination} {} {PUBLIC_PORT}\r\n",
        format_address(source.address),
        source.port
    )
    .into_bytes()
}

fn v2(source: Option<&Peer>, sni: &str) -> Vec<u8> {
    let authority = sni.as_bytes();
    let tlv = usize::from(!authority.is_empty() && authority.len() <= 255);
    let tlv_len = if tlv == 1 { 3 + authority.len() } else { 0 };
    let addresses = match source {
        None => 0,
        Some(Peer {
            address: IpAddr::V4(_),
            ..
        }) => 12,
        Some(Peer {
            address: IpAddr::V6(_),
            ..
        }) => 36,
    };
    let length = addresses + tlv_len;
    let mut out = Vec::with_capacity(16 + length);
    out.extend_from_slice(&V2_SIGNATURE);
    out.push(if source.is_some() { 0x21 } else { 0x20 });
    out.push(match source {
        None => 0x00,
        Some(Peer {
            address: IpAddr::V4(_),
            ..
        }) => 0x11,
        Some(Peer {
            address: IpAddr::V6(_),
            ..
        }) => 0x21,
    });
    out.extend_from_slice(&(length as u16).to_be_bytes());
    if let Some(source) = source {
        match source.address {
            IpAddr::V4(ip) => {
                out.extend_from_slice(&ip.octets());
                out.extend_from_slice(&[0, 0, 0, 0]);
            }
            IpAddr::V6(ip) => {
                out.extend_from_slice(&ip.octets());
                out.extend_from_slice(&[0u8; 16]);
            }
        }
        out.extend_from_slice(&source.port.to_be_bytes());
        out.extend_from_slice(&PUBLIC_PORT.to_be_bytes());
    }
    if tlv == 1 {
        out.push(0x02);
        out.extend_from_slice(&(authority.len() as u16).to_be_bytes());
        out.extend_from_slice(authority);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v1_formats_ipv4_ipv6_and_unknown() {
        assert_eq!(
            String::from_utf8(header(ProxyProtocol::V1, "192.0.2.10:5555", "example.test"))
                .unwrap(),
            "PROXY TCP4 192.0.2.10 0.0.0.0 5555 443\r\n"
        );
        assert_eq!(
            String::from_utf8(header(ProxyProtocol::V1, "[2001:db8::1]:8080", "")).unwrap(),
            "PROXY TCP6 2001:db8::1 :: 8080 443\r\n"
        );
        assert_eq!(
            header(ProxyProtocol::V1, "not-an-address", ""),
            b"PROXY UNKNOWN\r\n"
        );
    }

    #[test]
    fn v2_carries_authority_and_maps_ipv4_mapped_addresses() {
        let bytes = header(ProxyProtocol::V2, "[::ffff:192.0.2.1]:1234", "example.test");
        assert_eq!(&bytes[..12], &V2_SIGNATURE);
        assert_eq!(bytes[12], 0x21);
        assert_eq!(bytes[13], 0x11);
        let length = u16::from_be_bytes([bytes[14], bytes[15]]) as usize;
        assert_eq!(bytes.len(), 16 + length);
        let expected_len = 12 + 3 + "example.test".len();
        assert_eq!(length, expected_len);
        assert_eq!(&bytes[16..20], &[192, 0, 2, 1]);
        assert_eq!(&bytes[20..24], &[0, 0, 0, 0]);
        assert_eq!(u16::from_be_bytes([bytes[24], bytes[25]]), 1234);
        assert_eq!(u16::from_be_bytes([bytes[26], bytes[27]]), 443);
        assert_eq!(bytes[28], 0x02);
    }
}
