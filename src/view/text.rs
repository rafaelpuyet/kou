//! JavaScript-compatible string measurement, slicing and trimming used by view rules.

use serde_json::Number;

pub(crate) fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

fn utf16_byte_index(value: &str, target: usize) -> usize {
    let mut units = 0;
    for (index, character) in value.char_indices() {
        if units >= target {
            return index;
        }
        units += character.len_utf16();
    }
    value.len()
}

pub(crate) fn utf16_slice(value: &str, start: usize, end: usize) -> &str {
    if end <= start {
        return "";
    }
    let start = utf16_byte_index(value, start);
    let end = utf16_byte_index(value, end).max(start);
    &value[start..end]
}

pub(crate) fn utf16_slice_end(value: &str, max_units: usize) -> &str {
    let length = utf16_len(value);
    if length <= max_units {
        return value;
    }
    utf16_slice(value, length - max_units, length)
}

fn is_js_space(character: char) -> bool {
    matches!(
        character,
        '\u{0009}'..='\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

pub(crate) fn js_trim(value: &str) -> &str {
    value.trim_matches(is_js_space)
}

pub(crate) fn js_trim_start(value: &str) -> &str {
    value.trim_start_matches(is_js_space)
}

pub(crate) fn js_last_index_of_char(value: &str, needle: char, from: usize) -> isize {
    let units: Vec<u16> = value.encode_utf16().collect();
    if units.is_empty() {
        return -1;
    }
    let mut target = [0u16; 2];
    let encoded = needle.encode_utf16(&mut target);
    if encoded.len() != 1 {
        return -1;
    }
    let start = from.min(units.len() - 1);
    for index in (0..=start).rev() {
        if units[index] == encoded[0] {
            return index as isize;
        }
    }
    -1
}

pub(crate) fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

pub(crate) fn json_string(text: &str) -> String {
    serde_json::to_string(text).expect("strings always serialize to JSON")
}

pub(crate) fn js_number(number: &Number) -> String {
    if let Some(integer) = number.as_i64() {
        return integer.to_string();
    }
    if let Some(integer) = number.as_u64() {
        return integer.to_string();
    }
    if let Some(float) = number.as_f64()
        && float.fract() == 0.0
        && float.abs() < 1e21
    {
        return format!("{float:.0}");
    }
    number.to_string()
}
