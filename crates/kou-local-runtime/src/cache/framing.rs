use std::fs::File;
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::path::Path;

/// Checks that an ONNX ModelProto consumes the whole file: every top-level protobuf field
/// header and its declared payload must fit, and the last field must end exactly at EOF.
/// Only field headers are read, so the cost does not depend on the model size.
pub fn onnx_file_complete(path: &Path) -> bool {
    check(path).unwrap_or_default()
}

fn check(path: &Path) -> io::Result<bool> {
    let file = File::open(path)?;
    let size = file.metadata()?.len();
    if size == 0 {
        return Ok(false);
    }
    let mut reader = BufReader::new(file);
    let mut pos = 0u64;
    while pos < size {
        let Some(tag) = varint(&mut reader, &mut pos, size)? else {
            return Ok(false);
        };
        match tag % 8 {
            0 => {
                if varint(&mut reader, &mut pos, size)?.is_none() {
                    return Ok(false);
                }
            }
            1 => skip(&mut reader, &mut pos, 8, size)?,
            2 => {
                let Some(length) = varint(&mut reader, &mut pos, size)? else {
                    return Ok(false);
                };
                skip(&mut reader, &mut pos, length, size)?;
            }
            5 => skip(&mut reader, &mut pos, 4, size)?,
            _ => return Ok(false),
        }
        if pos > size {
            return Ok(false);
        }
    }
    Ok(pos == size)
}

fn read_byte<R: Read>(reader: &mut R, pos: &mut u64, size: u64) -> io::Result<Option<u8>> {
    if *pos >= size {
        return Ok(None);
    }
    let mut buf = [0u8; 1];
    match reader.read_exact(&mut buf) {
        Ok(()) => {
            *pos += 1;
            Ok(Some(buf[0]))
        }
        Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => Ok(None),
        Err(err) => Err(err),
    }
}

fn varint<R: Read>(reader: &mut R, pos: &mut u64, size: u64) -> io::Result<Option<u64>> {
    let mut value = 0u64;
    let mut shift = 0u32;
    for _ in 0..10 {
        let Some(byte) = read_byte(reader, pos, size)? else {
            return Ok(None);
        };
        value |= ((byte & 0x7f) as u64) << shift;
        if byte & 0x80 == 0 {
            return Ok(Some(value));
        }
        shift += 7;
        if shift > 49 {
            return Ok(None);
        }
    }
    Ok(None)
}

fn skip<R: Read + Seek>(reader: &mut R, pos: &mut u64, length: u64, size: u64) -> io::Result<()> {
    if length > size.saturating_sub(*pos) || length > i64::MAX as u64 {
        *pos = pos.saturating_add(length);
        return Ok(());
    }
    reader.seek(SeekFrom::Current(length as i64))?;
    *pos += length;
    Ok(())
}
