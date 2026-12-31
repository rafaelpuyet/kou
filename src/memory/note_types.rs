#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Document {
    pub path: String,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Omitted {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryList {
    pub path: String,
    pub folders: Vec<String>,
    pub notes: Vec<String>,
    pub profile: Option<Vec<String>>,
    pub journal: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawNote {
    pub path: String,
    pub content: String,
    pub version: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoteBundle {
    pub path: String,
    pub version: String,
    pub documents: Vec<Document>,
    pub omitted: Vec<Omitted>,
    pub complete: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WriteNote {
    pub path: String,
    pub version: String,
    pub changed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MoveNote {
    pub ok: bool,
    pub path: String,
    pub moved: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeleteNote {
    pub ok: bool,
    pub deleted: String,
}
