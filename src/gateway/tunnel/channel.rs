//! One public TLS connection terminated locally and forwarded to a local TCP target.
use std::sync::Arc;

use rustls::ServerConfig;
use rustls::pki_types::CertificateDer;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinSet;
use tokio_rustls::TlsAcceptor;

use super::protocol::MAX_PAYLOAD;
use super::routes::RouteTarget;
use super::storage::Identity;

const RAW_BUFFER: usize = 64 * 1024;
const COPY_BUFFER: usize = 16 * 1024;

pub(crate) type DataFrame = (u32, Vec<u8>);

pub(crate) enum ChannelIn {
    Data(Vec<u8>),
    End,
}

#[derive(Clone)]
pub(crate) struct ChannelOut {
    pub ctrl: mpsc::UnboundedSender<Value>,
    pub data: mpsc::Sender<DataFrame>,
}

pub(crate) struct ChannelHandle {
    pub tx: mpsc::Sender<ChannelIn>,
    _kill: oneshot::Sender<()>,
}

impl ChannelHandle {
    pub fn new() -> (Self, mpsc::Receiver<ChannelIn>, oneshot::Receiver<()>) {
        let (tx, rx) = mpsc::channel(32);
        let (kill_tx, kill_rx) = oneshot::channel();
        (ChannelHandle { tx, _kill: kill_tx }, rx, kill_rx)
    }
}

pub(crate) fn tls_acceptor(identity: &Identity) -> Result<TlsAcceptor, String> {
    let mut certs: Vec<CertificateDer<'static>> =
        rustls_pemfile::certs(&mut identity.certificate.as_bytes())
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| format!("Invalid tunnel certificate: {error}"))?;
    let chain = rustls_pemfile::certs(&mut identity.chain.as_bytes())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("Invalid tunnel certificate chain: {error}"))?;
    certs.extend(chain);
    if certs.is_empty() {
        return Err("The tunnel certificate is empty".into());
    }
    let key = rustls_pemfile::private_key(&mut identity.private_key.as_bytes())
        .map_err(|error| format!("Invalid tunnel private key: {error}"))?
        .ok_or_else(|| "The tunnel private key is missing".to_string())?;
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|error| format!("Invalid TLS protocol versions: {error}"))?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|error| format!("Invalid tunnel certificate key pair: {error}"))?;
    Ok(TlsAcceptor::from(Arc::new(config)))
}

pub(crate) async fn run_channel(
    conn: u32,
    target: RouteTarget,
    acceptor: TlsAcceptor,
    rx: mpsc::Receiver<ChannelIn>,
    mut kill: oneshot::Receiver<()>,
    out: ChannelOut,
    preamble: Option<Vec<u8>>,
) {
    let result = tokio::select! {
        _ = &mut kill => Ok(()),
        result = drive_channel(conn, target, acceptor, rx, &out, preamble) => result,
    };
    if let Err(code) = result {
        let _ = out
            .ctrl
            .send(json!({ "type": "reset", "conn": conn, "code": code }));
    }
}

async fn drive_channel(
    conn: u32,
    target: RouteTarget,
    acceptor: TlsAcceptor,
    mut rx: mpsc::Receiver<ChannelIn>,
    out: &ChannelOut,
    preamble: Option<Vec<u8>>,
) -> Result<(), &'static str> {
    let (raw_public, raw_tls) = tokio::io::duplex(RAW_BUFFER);
    let (mut raw_rd, mut raw_wr) = tokio::io::split(raw_public);
    let mut pumps: JoinSet<Result<(), &'static str>> = JoinSet::new();

    pumps.spawn(async move {
        while let Some(message) = rx.recv().await {
            match message {
                ChannelIn::Data(payload) => raw_wr
                    .write_all(&payload)
                    .await
                    .map_err(|_| "upstream_io_error")?,
                ChannelIn::End => {
                    let _ = raw_wr.shutdown().await;
                    return Ok(());
                }
            }
        }
        let _ = raw_wr.shutdown().await;
        Ok(())
    });

    let data_out = out.data.clone();
    pumps.spawn(async move {
        let mut buffer = vec![0u8; COPY_BUFFER];
        loop {
            let read = raw_rd
                .read(&mut buffer)
                .await
                .map_err(|_| "upstream_io_error")?;
            if read == 0 {
                return Ok(());
            }
            for chunk in buffer[..read].chunks(MAX_PAYLOAD) {
                if data_out.send((conn, chunk.to_vec())).await.is_err() {
                    return Ok(());
                }
            }
        }
    });

    let tls = acceptor
        .accept(raw_tls)
        .await
        .map_err(|_| "upstream_io_error")?;
    let tcp = TcpStream::connect((target.host.as_str(), target.port))
        .await
        .map_err(|_| "upstream_connect_failed")?;
    let _ = tcp.set_nodelay(true);

    let (mut tls_rd, mut tls_wr) = tokio::io::split(tls);
    let (mut tcp_rd, mut tcp_wr) = tcp.into_split();
    if let Some(preamble) = preamble {
        tcp_wr
            .write_all(&preamble)
            .await
            .map_err(|_| "upstream_io_error")?;
    }

    let to_upstream = async {
        let mut buffer = vec![0u8; COPY_BUFFER];
        loop {
            match tls_rd.read(&mut buffer).await {
                Ok(0) => {
                    let _ = tcp_wr.shutdown().await;
                    return Ok::<(), &'static str>(());
                }
                Ok(read) => tcp_wr
                    .write_all(&buffer[..read])
                    .await
                    .map_err(|_| "upstream_io_error")?,
                Err(_) => return Err("upstream_io_error"),
            }
        }
    };
    let from_upstream = async {
        let mut buffer = vec![0u8; COPY_BUFFER];
        loop {
            match tcp_rd.read(&mut buffer).await {
                Ok(0) => {
                    let _ = out.ctrl.send(json!({ "type": "end", "conn": conn }));
                    let _ = tls_wr.shutdown().await;
                    return Ok::<(), &'static str>(());
                }
                Ok(read) => tls_wr
                    .write_all(&buffer[..read])
                    .await
                    .map_err(|_| "upstream_io_error")?,
                Err(_) => return Err("upstream_io_error"),
            }
        }
    };
    tokio::pin!(to_upstream);
    tokio::pin!(from_upstream);

    let (mut up_done, mut down_done) = (false, false);
    while !(up_done && down_done) {
        tokio::select! {
            result = &mut to_upstream, if !up_done => {
                up_done = true;
                result?;
            }
            result = &mut from_upstream, if !down_done => {
                down_done = true;
                result?;
            }
            result = pumps.join_next(), if !pumps.is_empty() => {
                match result {
                    Some(Ok(Err(code))) => return Err(code),
                    Some(Err(_)) => return Err("upstream_io_error"),
                    _ => {}
                }
            }
        }
    }
    Ok(())
}
