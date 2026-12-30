//! Recoverable deleted chats: the archive files, their owned files and the cleanup pass.
mod archive;
mod deleted_chats;
mod events;
mod files;

pub use archive::{
    ArchiveInfo, ArchiveMark, ItemKind, archive_file, chat_dir, mark_archive, read_info,
    read_items, save_items, trash_dir, write_archive,
};
pub use deleted_chats::{
    DeletedChat, KEEP_MS, PASS_MS, delete_chat, list_deleted_chats, purge_chat, restore_chat,
    restore_chat_with, start_trash, sweep_trash,
};
pub use files::stamps_in;
