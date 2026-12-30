//! Cuts a text stream into complete sentences without losing characters.

const ABBREVIATIONS: &[&str] = &[
    "sr", "sra", "srta", "dr", "dra", "lic", "ing", "prof", "av", "avda", "nro", "num", "pg",
    "pag", "eg", "etc", "vs", "ud", "uds", "dpto", "tel",
];

fn terminator(character: char) -> bool {
    matches!(character, '.' | '!' | '?' | '…')
}

fn ends_abbreviation(text: &str) -> bool {
    let trimmed = text.trim();
    let Some(stem) = trimmed.strip_suffix('.') else {
        return false;
    };
    let tail: String = stem
        .chars()
        .rev()
        .take_while(|character| !character.is_whitespace() && *character != '.')
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    !tail.is_empty() && ABBREVIATIONS.contains(&tail.to_lowercase().as_str())
}

fn safe_cut(buffer: &[char], limit: usize) -> usize {
    if buffer.len() <= limit {
        return buffer.len();
    }
    let mut cut = buffer[..=limit.min(buffer.len() - 1)]
        .iter()
        .rposition(|character| *character == ' ')
        .unwrap_or(limit);
    if cut < 40 {
        cut = limit;
    }
    cut
}

pub fn take_sentences(buffer: &str, max_chars: usize) -> (Vec<String>, String) {
    let chars: Vec<char> = buffer.chars().collect();
    let mut sentences = Vec::new();
    let mut start = 0;
    let mut index = 0;
    while index < chars.len() {
        if !terminator(chars[index]) {
            index += 1;
            continue;
        }
        let mut end = index + 1;
        while end < chars.len() && terminator(chars[end]) {
            end += 1;
        }
        if end == chars.len() {
            break;
        }
        if !chars[end].is_whitespace() {
            index = end;
            continue;
        }
        let slice: String = chars[start..end].iter().collect();
        let candidate = slice.trim();
        if !candidate.is_empty() && !ends_abbreviation(&slice) {
            sentences.push(candidate.to_owned());
            start = end;
        }
        index = end;
    }

    let mut rest: String = chars[start..].iter().collect();
    while rest.chars().count() > max_chars {
        let rest_chars: Vec<char> = rest.chars().collect();
        let cut = safe_cut(&rest_chars, max_chars);
        let sentence: String = rest_chars[..cut]
            .iter()
            .collect::<String>()
            .trim()
            .to_owned();
        if !sentence.is_empty() {
            sentences.push(sentence);
        }
        rest = rest_chars[cut..].iter().collect();
    }
    (sentences, rest)
}
