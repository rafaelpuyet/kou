use super::{ModelTransport, TransportError};
use std::io::{self, Write};
use std::time::Duration;

const METADATA_TIMEOUT: Duration = Duration::from_secs(60);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// Real HTTP transport used for model metadata and weights. Metadata is buffered; weights
/// stream straight into the caller's writer so large models never sit in memory twice.
#[derive(Debug, Clone, Copy, Default)]
pub struct HttpTransport;

impl HttpTransport {
    pub fn new() -> Self {
        Self
    }

    fn client(timeout: Duration) -> Result<reqwest::blocking::Client, TransportError> {
        reqwest::blocking::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(timeout)
            .build()
            .map_err(|err| TransportError::Message(err.to_string()))
    }
}

impl ModelTransport for HttpTransport {
    fn fetch(&self, url: &str) -> Result<Vec<u8>, TransportError> {
        let response = Self::client(METADATA_TIMEOUT)?
            .get(url)
            .send()
            .map_err(|err| TransportError::Message(err.to_string()))?;
        if !response.status().is_success() {
            return Err(TransportError::Message(format!(
                "HTTP {} for {url}",
                response.status()
            )));
        }
        Ok(response
            .bytes()
            .map_err(|err| TransportError::Message(err.to_string()))?
            .to_vec())
    }

    fn fetch_streaming(&self, url: &str, sink: &mut dyn Write) -> Result<u64, TransportError> {
        let mut response = Self::client(DOWNLOAD_TIMEOUT)?
            .get(url)
            .send()
            .map_err(|err| TransportError::Message(err.to_string()))?;
        if !response.status().is_success() {
            return Err(TransportError::Message(format!(
                "HTTP {} for {url}",
                response.status()
            )));
        }
        match io::copy(&mut response, sink) {
            Ok(bytes) => Ok(bytes),
            Err(err) => Err(TransportError::Io(err)),
        }
    }
}
