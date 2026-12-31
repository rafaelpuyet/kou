use regex::Regex;

fn is_extended_pictographic(character: char) -> bool {
    let code = character as u32;
    matches!(
        code,
        0x00A9
            | 0x00AE
            | 0x203C
            | 0x2049
            | 0x2122
            | 0x2139
            | 0x2194..=0x2199
            | 0x21A9..=0x21AA
            | 0x231A..=0x231B
            | 0x2328
            | 0x23CF
            | 0x23E9..=0x23F3
            | 0x23F8..=0x23FA
            | 0x24C2
            | 0x25AA..=0x25AB
            | 0x25B6
            | 0x25C0
            | 0x25FB..=0x25FE
            | 0x2600..=0x27BF
            | 0x2934..=0x2935
            | 0x2B00..=0x2BFF
            | 0x3030
            | 0x303D
            | 0x3297
            | 0x3299
            | 0x1F000..=0x1FAFF
    )
}

fn is_regional_indicator(character: char) -> bool {
    matches!(character as u32, 0x1F1E6..=0x1F1FF)
}

fn removed_symbol(character: char) -> bool {
    is_extended_pictographic(character)
        || is_regional_indicator(character)
        || character == '\u{FE0F}'
        || character == '\u{20E3}'
        || is_format_or_surrogate(character)
}

fn is_format_or_surrogate(character: char) -> bool {
    let code = character as u32;
    matches!(
        code,
        0x00AD
            | 0x0600..=0x0605
            | 0x061C
            | 0x06DD
            | 0x070F
            | 0x0890..=0x0891
            | 0x08E2
            | 0x180E
            | 0x200B..=0x200F
            | 0x202A..=0x202E
            | 0x2060..=0x2064
            | 0x2066..=0x206F
            | 0xFEFF
            | 0xFFF9..=0xFFFB
            | 0x110BD
            | 0x110CD
            | 0x13430..=0x1343F
            | 0x1BCA0..=0x1BCA3
            | 0x1D173..=0x1D17A
            | 0xE0001
            | 0xE0020..=0xE007F
    )
}

/// What a voice can pronounce of `text`, or "" when it holds no word or number.
pub fn spoken_text(text: &str) -> String {
    let media = Regex::new(r"(?i)MEDIA:\S+").expect("valid media regex");
    let links = Regex::new(r"\[([^\]]+)\]\([^)\s]*\)").expect("valid link regex");
    let markers = Regex::new(r"(?m)^[ \t]*(?:#{1,6}|[-*•>])[ \t]+").expect("valid marker regex");
    let spaced = media.replace_all(text, "");
    let linked = links.replace_all(&spaced, "$1");
    let plain = markers.replace_all(&linked, "");
    let mut characters = String::with_capacity(plain.len());
    for character in plain.chars() {
        if removed_symbol(character) {
            continue;
        }
        if character == '\n' {
            characters.push('\n');
            continue;
        }
        if character.is_control() || character == '`' || character == '|' {
            characters.push(' ');
        } else {
            characters.push(character);
        }
    }
    let collapsed = collapse_spaces(&characters);
    let trimmed = collapsed.trim();
    if trimmed.chars().any(char::is_alphanumeric) {
        trimmed.to_owned()
    } else {
        String::new()
    }
}

fn collapse_spaces(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut previous_space = false;
    for character in text.chars() {
        let is_horizontal_space = character == ' ' || character == '\t';
        if is_horizontal_space {
            if !previous_space {
                out.push(' ');
            }
            previous_space = true;
        } else {
            out.push(character);
            previous_space = false;
        }
    }
    out
}
