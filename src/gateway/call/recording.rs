//! Call recordings: separate mic/voice PCM tracks joined into one stereo WAV plus the calls table.
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use kou_protocol::CallTurn;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use super::live_audio::{float_to_pcm16, js_round};

const RATE: u32 = 16_000;
pub(super) const BYTES_PER_MS: usize = (RATE as usize * 2) / 1000;

fn calls_db<T>(
    data_dir: &Path,
    work: impl FnOnce(&Connection) -> rusqlite::Result<T>,
) -> Result<T, String> {
    fs::create_dir_all(data_dir).map_err(|error| error.to_string())?;
    let db = Connection::open(data_dir.join("kou.db")).map_err(|error| error.to_string())?;
    db.execute_batch(
        "PRAGMA busy_timeout = 5000;
         CREATE TABLE IF NOT EXISTS calls (
           id TEXT PRIMARY KEY, session_id TEXT NOT NULL, started_at INTEGER NOT NULL,
           ended_at INTEGER, duration_ms INTEGER, path TEXT, initiator TEXT NOT NULL
         )",
    )
    .map_err(|error| error.to_string())?;
    work(&db).map_err(|error| error.to_string())
}

pub fn start_call_record(
    data_dir: &Path,
    id: &str,
    at: i64,
    initiator: &str,
) -> Result<(), String> {
    calls_db(data_dir, |db| {
        db.execute(
            "INSERT OR IGNORE INTO calls (id, session_id, started_at, initiator) VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![id, id, at, initiator],
        )?;
        Ok(())
    })
}

pub fn end_call_record(
    data_dir: &Path,
    id: &str,
    at: i64,
    duration_ms: i64,
    path: Option<&Path>,
) -> Result<(), String> {
    calls_db(data_dir, |db| {
        db.execute(
            "UPDATE calls SET ended_at = ?1, duration_ms = ?2, path = ?3 WHERE id = ?4",
            rusqlite::params![
                at,
                duration_ms,
                path.map(|path| path.to_string_lossy().into_owned()),
                id
            ],
        )?;
        Ok(())
    })
}

fn valid_call_id(id: &str) -> bool {
    id.strip_prefix("call-").is_some_and(|rest| {
        rest.len() == 36
            && rest
                .chars()
                .all(|character| character.is_ascii_hexdigit() || character == '-')
    })
}

fn valid_audio_name(name: &str) -> bool {
    let Some((id, extension)) = name.rsplit_once('.') else {
        return false;
    };
    valid_call_id(id) && matches!(extension, "opus" | "ogg" | "wav")
}

pub fn call_audio_path(data_dir: &Path, id: &str) -> Option<PathBuf> {
    if !valid_call_id(id) {
        return None;
    }
    let stored: Option<Option<String>> = calls_db(data_dir, |db| {
        let mut statement =
            db.prepare("SELECT path FROM calls WHERE id = ?1 AND ended_at IS NOT NULL")?;
        let mut rows = statement.query([id])?;
        match rows.next()? {
            Some(row) => Ok(Some(row.get::<_, Option<String>>(0)?)),
            None => Ok(None),
        }
    })
    .ok()?;
    let stored = stored.flatten()?;
    let name = Path::new(&stored).file_name()?.to_str()?;
    if !valid_audio_name(name) {
        return None;
    }
    Some(data_dir.join("calls").join(name))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncompleteCall {
    pub id: String,
    pub started_at: i64,
    pub initiator: String,
}

pub fn incomplete_calls(data_dir: &Path) -> Result<Vec<IncompleteCall>, String> {
    calls_db(data_dir, |db| {
        let mut statement = db.prepare(
            "SELECT id, started_at, initiator FROM calls WHERE ended_at IS NULL ORDER BY started_at",
        )?;
        let rows = statement.query_map([], |row| {
            Ok(IncompleteCall {
                id: row.get(0)?,
                started_at: row.get(1)?,
                initiator: row.get(2)?,
            })
        })?;
        rows.collect()
    })
}

pub(super) struct CallFiles {
    pub(super) mic: PathBuf,
    pub(super) voice: PathBuf,
    pub(super) turns: PathBuf,
}

pub(super) fn files_of(data_dir: &Path, id: &str) -> CallFiles {
    let base = data_dir.join("calls").join(id);
    CallFiles {
        mic: base.with_extension("mic.pcm"),
        voice: base.with_extension("voice.pcm"),
        turns: base.with_extension("turns.jsonl"),
    }
}

fn write_stereo_wav(
    mic_path: &Path,
    voice_path: &Path,
    output_path: &Path,
    pcm_bytes: usize,
) -> Result<(), String> {
    let frames = pcm_bytes / 2;
    let data_bytes = frames * 4;
    let mut header = [0u8; 44];
    header[0..4].copy_from_slice(b"RIFF");
    header[4..8].copy_from_slice(&((36 + data_bytes) as u32).to_le_bytes());
    header[8..12].copy_from_slice(b"WAVE");
    header[12..16].copy_from_slice(b"fmt ");
    header[16..20].copy_from_slice(&16u32.to_le_bytes());
    header[20..22].copy_from_slice(&1u16.to_le_bytes());
    header[22..24].copy_from_slice(&2u16.to_le_bytes());
    header[24..28].copy_from_slice(&RATE.to_le_bytes());
    header[28..32].copy_from_slice(&(RATE * 4).to_le_bytes());
    header[32..34].copy_from_slice(&4u16.to_le_bytes());
    header[34..36].copy_from_slice(&16u16.to_le_bytes());
    header[36..40].copy_from_slice(b"data");
    header[40..44].copy_from_slice(&(data_bytes as u32).to_le_bytes());

    let mut mic = File::open(mic_path).map_err(|error| error.to_string())?;
    let mut voice = File::open(voice_path).map_err(|error| error.to_string())?;
    let mut out = File::create(output_path).map_err(|error| error.to_string())?;
    out.write_all(&header).map_err(|error| error.to_string())?;

    let mut mic_bytes = vec![0u8; pcm_bytes];
    let mut voice_bytes = vec![0u8; pcm_bytes];
    let read = |file: &mut File, buffer: &mut [u8]| -> Result<(), String> {
        let mut filled = 0;
        while filled < buffer.len() {
            match file.read(&mut buffer[filled..]) {
                Ok(0) => break,
                Ok(count) => filled += count,
                Err(error) => return Err(error.to_string()),
            }
        }
        Ok(())
    };
    read(&mut mic, &mut mic_bytes)?;
    read(&mut voice, &mut voice_bytes)?;
    let mut interleaved = Vec::with_capacity(data_bytes);
    for frame in 0..frames {
        let offset = frame * 2;
        interleaved.extend_from_slice(&mic_bytes[offset..offset + 2]);
        interleaved.extend_from_slice(&voice_bytes[offset..offset + 2]);
    }
    out.write_all(&interleaved)
        .map_err(|error| error.to_string())?;
    Ok(())
}

pub(super) fn encode_tracks(data_dir: &Path, id: &str, length: usize) -> Result<PathBuf, String> {
    let files = files_of(data_dir, id);
    let opus_path = data_dir.join("calls").join(format!("{id}.opus"));
    if super::recording_opus::encode_stereo_opus(&files.mic, &files.voice, &opus_path, length)
        .is_ok()
    {
        return Ok(opus_path);
    }
    let wav_path = data_dir.join("calls").join(format!("{id}.wav"));
    write_stereo_wav(&files.mic, &files.voice, &wav_path, length)?;
    Ok(wav_path)
}

pub(super) fn drop_tracks(files: &CallFiles) {
    let _ = fs::remove_file(&files.mic);
    let _ = fs::remove_file(&files.voice);
    let _ = fs::remove_file(&files.turns);
}

#[derive(Serialize)]
struct TurnHeader<'a> {
    #[serde(rename = "chatSessionId", skip_serializing_if = "Option::is_none")]
    chat_session_id: Option<&'a str>,
}

pub struct Recording {
    data_dir: PathBuf,
    id: String,
    started_at: i64,
    files: CallFiles,
    mic: File,
    voice: File,
    turns: File,
    mic_position: usize,
    voice_position: usize,
}

impl Recording {
    fn pos_at(&self, at: i64) -> usize {
        at.saturating_sub(self.started_at).max(0) as usize * BYTES_PER_MS
    }

    pub fn new(
        data_dir: &Path,
        id: &str,
        started_at: i64,
        initiator: &str,
        chat_session_id: Option<&str>,
    ) -> Result<Self, String> {
        start_call_record(data_dir, id, started_at, initiator)?;
        let dir = data_dir.join("calls");
        fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
        let files = files_of(data_dir, id);
        let mut turns = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&files.turns)
            .map_err(|error| error.to_string())?;
        let header = serde_json::to_string(&TurnHeader { chat_session_id })
            .map_err(|error| error.to_string())?;
        writeln!(turns, "{header}").map_err(|error| error.to_string())?;
        let mic = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&files.mic)
            .map_err(|error| error.to_string())?;
        let voice = match OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&files.voice)
        {
            Ok(file) => file,
            Err(error) => {
                let _ = fs::remove_file(&files.mic);
                let _ = fs::remove_file(&files.turns);
                return Err(error.to_string());
            }
        };
        Ok(Recording {
            data_dir: data_dir.to_path_buf(),
            id: id.to_owned(),
            started_at,
            files,
            mic,
            voice,
            turns,
            mic_position: 0,
            voice_position: 0,
        })
    }

    pub fn turn(&mut self, turn: &CallTurn) -> Result<(), String> {
        let line = serde_json::to_string(turn).map_err(|error| error.to_string())?;
        writeln!(self.turns, "{line}").map_err(|error| error.to_string())
    }

    pub fn mic(&mut self, pcm: &[u8], at: i64) -> Result<(), String> {
        let length = pcm.len() - pcm.len() % 2;
        let position = self
            .mic_position
            .max(self.pos_at(at).saturating_sub(length));
        self.mic
            .seek(SeekFrom::Start(position as u64))
            .map_err(|error| error.to_string())?;
        self.mic
            .write_all(&pcm[..length])
            .map_err(|error| error.to_string())?;
        self.mic_position = position + length;
        Ok(())
    }

    pub fn voice(&mut self, wav_bytes: &[u8], at: i64) -> Result<(), String> {
        let samples = crate::voice::audio::decode_wav(wav_bytes)?;
        let pcm = float_to_pcm16(&samples);
        let position = self.voice_position.max(self.pos_at(at));
        self.voice
            .seek(SeekFrom::Start(position as u64))
            .map_err(|error| error.to_string())?;
        self.voice
            .write_all(&pcm)
            .map_err(|error| error.to_string())?;
        self.voice_position = position + pcm.len();
        Ok(())
    }

    pub fn interrupt(&mut self, at: i64) {
        let limit = self.pos_at(at);
        if self.voice_position <= limit {
            return;
        }
        self.voice_position = limit;
        let _ = self.voice.set_len(limit as u64);
    }

    pub fn finish(self, at: i64, complete: bool) -> Result<Option<PathBuf>, String> {
        let length = BYTES_PER_MS.max(self.mic_position).max(self.pos_at(at));
        let _ = self.mic.set_len(length as u64);
        let _ = self.voice.set_len(length as u64);
        drop(self.mic);
        drop(self.voice);
        drop(self.turns);
        let duration_ms = byte_js_round(length as f64 / BYTES_PER_MS as f64);
        let stored = match encode_tracks(&self.data_dir, &self.id, length) {
            Ok(path) => Some(path),
            Err(error) => {
                let _ = end_call_record(&self.data_dir, &self.id, at, duration_ms, None);
                return Err(error);
            }
        };
        let kept = if complete { stored.as_deref() } else { None };
        end_call_record(&self.data_dir, &self.id, at, duration_ms, kept)?;
        drop_tracks(&self.files);
        Ok(stored)
    }
}

pub(super) fn byte_js_round(value: f64) -> i64 {
    js_round(value)
}
