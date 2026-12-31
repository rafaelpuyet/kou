pub const DEFAULT_EXEC_TIMEOUT_MS: u64 = 30_000;
pub const MAX_EXEC_TIMEOUT_MS: u64 = 120_000;
pub const MAX_FILE_CHARS: usize = 200_000;
pub const MAX_IMAGE_BYTES: usize = 5 * 1024 * 1024;
/// Cap for audio/video files loaded into the model context.
pub const MAX_MEDIA_BYTES: usize = 20 * 1024 * 1024;
