use serde_json::{Map, Value, json};

pub(crate) fn search_properties() -> Map<String, Value> {
    let mut map = Map::new();
    map.insert("query".into(), json!({"type": "string", "minLength": 1, "maxLength": 200, "description": "Search phrase or exact ID"}));
    map.insert("regex".into(), json!({"type": "string", "minLength": 1, "maxLength": 300, "description": "Pattern without slashes over indexed text. Combine with semantic or keyword to rank matching evidence higher."}));
    map.insert(
        "ignoreCase".into(),
        json!({"type": "boolean", "description": "Ignore case for regex, default true"}),
    );
    map.insert("semantic".into(), json!({"type": "array", "items": {"type": "string", "minLength": 1, "maxLength": 1000}, "maxItems": 5, "description": "Phrasings of what you are looking for (meaning-based)"}));
    map.insert("keyword".into(), json!({"type": "array", "items": {"type": "string", "minLength": 1, "maxLength": 200}, "maxItems": 5, "description": "Exact terms: names, identifiers, dates, rare words"}));
    map.insert("topK".into(), json!({"type": "integer", "minimum": 1, "maximum": 20, "description": "How many results to return"}));
    map
}

pub(crate) fn search_schema() -> Value {
    json!({"type": "object", "properties": Value::Object(search_properties())})
}

pub(crate) fn verb_description(verb: &str) -> String {
    match verb {
        "manual_list" => "Lists the manual at a route: the folders inside it and the documents it holds, each with the line saying what it covers. Start here; open a document only when its card says it applies.",
        "manual_search" => "Finds current manual documents by exact ID or route, keywords, or meaning. Compare the returned coverage cards, then open an applicable document with manual (action read) to load its full text and required references.",
        "manual_read" => "Reads one document. By default it returns the document with everything it requires already inlined, in order and once each, plus whether the closure is complete. With raw it returns the document as stored, links intact — that is what you edit.",
        "manual_write" => "Creates or replaces a document. A document needs an id, a route in the tree, a body, and — if it is a situation — a line saying what it covers and what it does not. Replacing one requires the version you read; the manual refuses a stale one and refuses a body that already carries expanded text.",
        "manual_move" => "Moves a document to another route in the tree. Every document that requires it keeps pointing at it.",
        _ => "Deletes a document. It refuses while another document requires it: repair those first, then delete.",
    }
    .to_owned()
}

pub(crate) fn verb_parameters(verb: &str) -> Value {
    match verb {
        "manual_list" => json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "maxLength": 200, "description": "Route inside the manual (default: the root)"}
            }
        }),
        "manual_search" => search_schema(),
        "manual_read" => json!({
            "type": "object",
            "properties": {
                "id": {"type": "string", "minLength": 1, "maxLength": 120, "description": "Document id"},
                "raw": {"type": "boolean", "default": false, "description": "Return the document as stored, for editing"}
            },
            "required": ["id"]
        }),
        "manual_write" => json!({
            "type": "object",
            "properties": {
                "id": {"type": "string", "minLength": 1, "maxLength": 120, "pattern": "^[A-Za-z0-9][A-Za-z0-9_.-]*$", "description": "id may only contain letters, digits, dot, dash and underscore"},
                "route": {"type": "string", "minLength": 1, "maxLength": 200, "description": "Route in the tree, segments separated by ' > '"},
                "kind": {"type": "string", "enum": ["info", "situation"], "default": "info"},
                "body": {"type": "string", "minLength": 1, "maxLength": 20000, "description": "The text, with its [[id]] references intact"},
                "covers": {"type": "string", "maxLength": 400, "description": "What this covers; required for a situation"},
                "doesNotCover": {"type": "string", "maxLength": 400, "description": "What this does not cover, and where that is handled"},
                "requires": {"type": "array", "items": {"type": "string", "minLength": 1, "maxLength": 120}, "maxItems": 30, "default": []},
                "version": {"type": "integer", "minimum": 1, "description": "Version you read; required to replace"},
                "allowDrop": {"type": "array", "items": {"type": "string", "minLength": 1, "maxLength": 120}, "maxItems": 30, "default": [], "description": "Requirement ids you are removing on purpose"}
            },
            "required": ["id", "route", "body"]
        }),
        "manual_move" => json!({
            "type": "object",
            "properties": {
                "id": {"type": "string", "minLength": 1, "maxLength": 120},
                "route": {"type": "string", "minLength": 1, "maxLength": 200, "description": "Route in the tree, segments separated by ' > '"},
                "version": {"type": "integer", "minimum": 1}
            },
            "required": ["id", "route"]
        }),
        _ => json!({
            "type": "object",
            "properties": {
                "id": {"type": "string", "minLength": 1, "maxLength": 120},
                "version": {"type": "integer", "minimum": 1}
            },
            "required": ["id"]
        }),
    }
}

pub(crate) fn tool_description() -> String {
    "The owner's manual. `search` finds cards by ID, route, meaning, keywords or regex, `list` browses a route, `read` opens a document, `write` creates or replaces one, `move` changes its route and `delete` removes it. Start with list or search; open a document only when its card says it applies.".to_owned()
}

pub(crate) fn tool_parameters() -> Value {
    let mut props = search_properties();
    props.insert(
        "action".into(),
        json!({"type": "string", "enum": ["search", "list", "read", "write", "move", "delete"]}),
    );
    props.insert(
        "path".into(),
        json!({"type": "string", "description": "list: route to browse"}),
    );
    props.insert(
        "id".into(),
        json!({"type": "string", "description": "read/write/move/delete: document id"}),
    );
    props.insert(
        "route".into(),
        json!({"type": "string", "description": "write/move: route in the tree"}),
    );
    props.insert(
        "kind".into(),
        json!({"type": "string", "description": "write: info or situation"}),
    );
    props.insert(
        "body".into(),
        json!({"type": "string", "description": "write: document body"}),
    );
    props.insert(
        "covers".into(),
        json!({"type": "string", "description": "write: what a situation covers"}),
    );
    props.insert(
        "doesNotCover".into(),
        json!({"type": "string", "description": "write: what it excludes"}),
    );
    props.insert("requires".into(), json!({"type": "array", "items": {"type": "string"}, "description": "write: document ids it requires"}));
    props.insert("allowDrop".into(), json!({"type": "array", "items": {"type": "string"}, "description": "write: requirements intentionally dropped"}));
    props.insert(
        "content".into(),
        json!({"type": "string", "description": "write: full Markdown"}),
    );
    props.insert(
        "raw".into(),
        json!({"type": "boolean", "description": "read: stored source for editing"}),
    );
    props.insert(
        "version".into(),
        json!({
            "type": "integer",
            "minimum": -9007199254740991i64,
            "maximum": 9007199254740991i64,
            "description": "write/move/delete: version you read"
        }),
    );
    json!({"type": "object", "properties": Value::Object(props), "required": ["action"]})
}
