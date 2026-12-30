#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyStroke {
    pub vk: u16,
    pub extended: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedKeyCombo {
    pub modifiers: Vec<KeyStroke>,
    pub key: Option<KeyStroke>,
}

pub const KEY_NAMES: &[&str] = &[
    "ctrl",
    "control",
    "shift",
    "alt",
    "win",
    "meta",
    "enter",
    "return",
    "tab",
    "esc",
    "escape",
    "space",
    "backspace",
    "delete",
    "del",
    "insert",
    "ins",
    "up",
    "down",
    "left",
    "right",
    "home",
    "end",
    "pageup",
    "pgup",
    "pagedown",
    "pgdn",
    "f1",
    "f2",
    "f3",
    "f4",
    "f5",
    "f6",
    "f7",
    "f8",
    "f9",
    "f10",
    "f11",
    "f12",
    "a-z",
    "0-9",
    "-",
    "=",
    "[",
    "]",
    "\\",
    ";",
    "'",
    "`",
    ",",
    ".",
    "/",
    "!",
    "@",
    "#",
    "$",
    "%",
    "^",
    "&",
    "*",
    "(",
    ")",
    "_",
    "{",
    "}",
    "|",
    ":",
    "\"",
    "<",
    ">",
    "?",
    "~",
];

fn modifier_key(name: &str) -> Option<KeyStroke> {
    let (vk, extended) = match name {
        "ctrl" | "control" => (0x11, false),
        "shift" => (0x10, false),
        "alt" => (0x12, false),
        "win" | "meta" => (0x5b, true),
        _ => return None,
    };
    Some(KeyStroke { vk, extended })
}

fn named_key(name: &str) -> Option<KeyStroke> {
    let (vk, extended) = match name {
        "enter" | "return" => (0x0d, false),
        "tab" => (0x09, false),
        "esc" | "escape" => (0x1b, false),
        "space" => (0x20, false),
        "backspace" => (0x08, false),
        "delete" | "del" => (0x2e, true),
        "insert" | "ins" => (0x2d, true),
        "up" | "arrowup" => (0x26, true),
        "down" | "arrowdown" => (0x28, true),
        "left" | "arrowleft" => (0x25, true),
        "right" | "arrowright" => (0x27, true),
        "home" => (0x24, true),
        "end" => (0x23, true),
        "pageup" | "pgup" => (0x21, true),
        "pagedown" | "pgdn" => (0x22, true),
        "f1" => (0x70, false),
        "f2" => (0x71, false),
        "f3" => (0x72, false),
        "f4" => (0x73, false),
        "f5" => (0x74, false),
        "f6" => (0x75, false),
        "f7" => (0x76, false),
        "f8" => (0x77, false),
        "f9" => (0x78, false),
        "f10" => (0x79, false),
        "f11" => (0x7a, false),
        "f12" => (0x7b, false),
        "-" => (0xbd, false),
        "=" => (0xbb, false),
        "[" => (0xdb, false),
        "]" => (0xdd, false),
        "\\" => (0xdc, false),
        ";" => (0xba, false),
        "'" => (0xde, false),
        "`" => (0xc0, false),
        "," => (0xbc, false),
        "." => (0xbe, false),
        "/" => (0xbf, false),
        _ => return None,
    };
    Some(KeyStroke { vk, extended })
}

fn shifted_symbol(name: &str) -> Option<KeyStroke> {
    let (vk, extended) = match name {
        "!" => (0x31, false),
        "@" => (0x32, false),
        "#" => (0x33, false),
        "$" => (0x34, false),
        "%" => (0x35, false),
        "^" => (0x36, false),
        "&" => (0x37, false),
        "*" => (0x38, false),
        "(" => (0x39, false),
        ")" => (0x30, false),
        "_" => (0xbd, false),
        "{" => (0xdb, false),
        "}" => (0xdd, false),
        "|" => (0xdc, false),
        ":" => (0xba, false),
        "\"" => (0xde, false),
        "<" => (0xbc, false),
        ">" => (0xbe, false),
        "?" => (0xbf, false),
        "~" => (0xc0, false),
        _ => return None,
    };
    Some(KeyStroke { vk, extended })
}

fn single_key(part: &str) -> Option<KeyStroke> {
    if let Some(named) = named_key(part) {
        return Some(named);
    }
    let mut chars = part.chars();
    let ch = chars.next()?;
    if chars.next().is_some() {
        return None;
    }
    if ch.is_ascii_lowercase() {
        return Some(KeyStroke {
            vk: ch.to_ascii_uppercase() as u16,
            extended: false,
        });
    }
    if ch.is_ascii_digit() {
        return Some(KeyStroke {
            vk: ch as u16,
            extended: false,
        });
    }
    None
}

pub fn parse_key_combo(combo: &str) -> Result<ParsedKeyCombo, String> {
    let raw = combo.trim();
    if raw.is_empty() {
        return Err("computer: key combo is required".to_owned());
    }
    let parts: Vec<String> = raw
        .split('+')
        .map(|part| part.trim().to_lowercase())
        .collect();
    if parts.iter().any(String::is_empty) {
        return Err(format!("computer: invalid key combo \"{combo}\""));
    }
    let mut modifiers: Vec<KeyStroke> = Vec::new();
    let mut seen: Vec<u16> = Vec::new();
    let mut main: Option<KeyStroke> = None;
    for part in &parts {
        if let Some(modifier) = modifier_key(part) {
            if !seen.contains(&modifier.vk) {
                seen.push(modifier.vk);
                modifiers.push(modifier);
            }
            continue;
        }
        let shifted = shifted_symbol(part);
        let key = shifted.or_else(|| single_key(part));
        let Some(key) = key else {
            return Err(format!(
                "computer: unknown key \"{part}\" in combo \"{combo}\"; valid names: {}",
                KEY_NAMES.join(", ")
            ));
        };
        if shifted.is_some() {
            let shift = KeyStroke {
                vk: 0x10,
                extended: false,
            };
            if !seen.contains(&shift.vk) {
                seen.push(shift.vk);
                modifiers.push(shift);
            }
        }
        if main.is_some() {
            return Err(format!(
                "computer: key combo \"{combo}\" must have a single main key (e.g. ctrl+shift+s)"
            ));
        }
        main = Some(key);
    }
    if main.is_none() && modifiers.is_empty() {
        return Err(format!("computer: invalid key combo \"{combo}\""));
    }
    Ok(ParsedKeyCombo {
        modifiers,
        key: main,
    })
}
