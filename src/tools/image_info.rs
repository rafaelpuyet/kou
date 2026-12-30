//! Pure-byte image sniffing: format, animation and optional dimensions, no blind decode.
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ImageFormat {
    Png,
    Apng,
    Jpeg,
    Gif,
    Webp,
    Bmp,
    Svg,
    Avif,
    Heic,
    Unknown,
}

impl ImageFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            ImageFormat::Png => "png",
            ImageFormat::Apng => "apng",
            ImageFormat::Jpeg => "jpeg",
            ImageFormat::Gif => "gif",
            ImageFormat::Webp => "webp",
            ImageFormat::Bmp => "bmp",
            ImageFormat::Svg => "svg",
            ImageFormat::Avif => "avif",
            ImageFormat::Heic => "heic",
            ImageFormat::Unknown => "unknown",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ImageInfo {
    pub format: ImageFormat,
    pub mime: String,
    pub animated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ImageProbe {
    pub format: ImageFormat,
    pub mime: String,
    pub animated: bool,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub bytes: usize,
}

const PNG_SIG: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

fn latin1(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| *byte as char).collect()
}

fn png_animated(bytes: &[u8]) -> bool {
    let mut offset = 8usize;
    while offset + 8 <= bytes.len() {
        let len = u32::from_be_bytes([
            bytes[offset],
            bytes[offset + 1],
            bytes[offset + 2],
            bytes[offset + 3],
        ]) as usize;
        let kind = &bytes[offset + 4..offset + 8];
        if kind == b"acTL" {
            return true;
        }
        if kind == b"IDAT" || kind == b"IEND" {
            return false;
        }
        offset = match offset.checked_add(12 + len) {
            Some(next) => next,
            None => break,
        };
    }
    false
}

fn webp_animated(bytes: &[u8]) -> bool {
    let mut offset = 12usize;
    while offset + 8 <= bytes.len() {
        let tag = &bytes[offset..offset + 4];
        let size = u32::from_le_bytes([
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]) as usize;
        if tag == b"ANIM" || tag == b"ANMF" {
            return true;
        }
        if tag == b"VP8X" && bytes.get(offset + 8).is_some_and(|byte| (byte & 0x02) != 0) {
            return true;
        }
        offset = match offset.checked_add(8 + size + (size % 2)) {
            Some(next) => next,
            None => break,
        };
    }
    false
}

pub fn sniff_image(bytes: &[u8]) -> ImageInfo {
    if bytes.len() >= 8 && bytes[..8] == PNG_SIG {
        let animated = png_animated(bytes);
        return ImageInfo {
            format: if animated {
                ImageFormat::Apng
            } else {
                ImageFormat::Png
            },
            mime: "image/png".to_owned(),
            animated,
        };
    }
    if bytes.len() >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff {
        return ImageInfo {
            format: ImageFormat::Jpeg,
            mime: "image/jpeg".to_owned(),
            animated: false,
        };
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        let animated = bytes
            .windows("NETSCAPE2.0".len())
            .any(|window| window == b"NETSCAPE2.0");
        return ImageInfo {
            format: ImageFormat::Gif,
            mime: "image/gif".to_owned(),
            animated,
        };
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return ImageInfo {
            format: ImageFormat::Webp,
            mime: "image/webp".to_owned(),
            animated: webp_animated(bytes),
        };
    }
    if bytes.len() >= 2 && bytes[0] == 0x42 && bytes[1] == 0x4d {
        return ImageInfo {
            format: ImageFormat::Bmp,
            mime: "image/bmp".to_owned(),
            animated: false,
        };
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        let brands = latin1(&bytes[8..bytes.len().min(32)]);
        let has = |needle: &str| brands.contains(needle);
        if has("avif") || has("avis") || has("av01") {
            return ImageInfo {
                format: ImageFormat::Avif,
                mime: "image/avif".to_owned(),
                animated: false,
            };
        }
        if [
            "heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1",
        ]
        .iter()
        .any(|needle| has(needle))
        {
            return ImageInfo {
                format: ImageFormat::Heic,
                mime: "image/heic".to_owned(),
                animated: false,
            };
        }
    }
    let head = latin1(&bytes[..bytes.len().min(256)]);
    let head = head.trim_start();
    if head.starts_with("<svg") || (head.starts_with("<?xml") && head.contains("<svg")) {
        return ImageInfo {
            format: ImageFormat::Svg,
            mime: "image/svg+xml".to_owned(),
            animated: false,
        };
    }
    ImageInfo {
        format: ImageFormat::Unknown,
        mime: String::new(),
        animated: false,
    }
}

pub fn unsupported_for_vision(info: &ImageInfo) -> Option<String> {
    if info.animated {
        return Some(format!(
            "animated {} image: only a single still frame can be analyzed, and a multi-frame image makes the vision model fail silently and confabulate",
            info.format.as_str()
        ));
    }
    if info.format == ImageFormat::Svg {
        return Some("SVG is not a raster image the vision model can read".to_owned());
    }
    if info.format == ImageFormat::Unknown {
        return Some(
            "the bytes are not a recognizable raster image (corrupt or unsupported format)"
                .to_owned(),
        );
    }
    None
}

/// Dimensions when the bytes decode as an image this build can read; size is always bytes.len().
pub fn probe_image(bytes: &[u8]) -> ImageProbe {
    let info = sniff_image(bytes);
    let dimensions = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .ok()
        .and_then(|reader| reader.into_dimensions().ok());
    ImageProbe {
        format: info.format,
        mime: info.mime,
        animated: info.animated,
        width: dimensions.map(|(width, _)| width),
        height: dimensions.map(|(_, height)| height),
        bytes: bytes.len(),
    }
}
