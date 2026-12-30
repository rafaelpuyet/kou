//! Counts tokens with the `o200k_base` vocabulary. Every installed version decides with this
//! count when a conversation is summarized.
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap};
use std::io::Read;
use std::sync::LazyLock;

use regex::Regex;

/// One length byte and the token bytes, in rank order.
static VOCABULARY: &[u8] = include_bytes!("o200k_base.bin.gz");

static RANKS: LazyLock<HashMap<&'static [u8], u32>> = LazyLock::new(|| {
    let mut tokens = Vec::new();
    flate2::read::GzDecoder::new(VOCABULARY)
        .read_to_end(&mut tokens)
        .expect("vocabulary");
    let mut rest: &'static [u8] = tokens.leak();
    let mut ranks = HashMap::with_capacity(200_000);
    while let Some((length, tail)) = rest.split_first() {
        let (token, next) = tail.split_at(usize::from(*length));
        ranks.insert(token, ranks.len() as u32);
        rest = next;
    }
    ranks
});

static PIECES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"[^\r\n\p{L}\p{N}]?[\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}]*[\p{Ll}\p{Lm}\p{Lo}\p{M}]+(?i:'s|'t|'re|'ve|'m|'ll|'d)?",
        r"|[^\r\n\p{L}\p{N}]?[\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}]+[\p{Ll}\p{Lm}\p{Lo}\p{M}]*(?i:'s|'t|'re|'ve|'m|'ll|'d)?",
        r"|\p{N}{1,3}| ?[^\s\p{L}\p{N}]+[\r\n/]*|\s*[\r\n]+|\s+",
    ))
    .expect("token pieces")
});

pub(super) fn count_tokens(text: &str) -> usize {
    let mut total = 0;
    let mut position = 0;
    while let Some(found) = PIECES.find_at(text, position) {
        let mut end = found.end();
        // A run of spaces leaves its last one to the word that follows.
        if end < text.len()
            && let Some(last) = found.as_str().chars().next_back()
            && last.is_whitespace()
            && !matches!(last, '\r' | '\n')
            && found.start() + last.len_utf8() < end
            && found.as_str().trim().is_empty()
        {
            end -= last.len_utf8();
        }
        total += count_piece(&text.as_bytes()[found.start()..end]);
        position = end;
    }
    total
}

fn count_piece(piece: &[u8]) -> usize {
    let ranks = &*RANKS;
    if ranks.contains_key(piece) {
        return 1;
    }
    // `ends[start]` is where the part beginning at `start` ends; zero once it was merged away.
    let mut ends: Vec<usize> = (1..=piece.len()).collect();
    let mut starts: Vec<usize> = (0..piece.len()).collect();
    let mut pairs = BinaryHeap::new();
    let offer = |pairs: &mut BinaryHeap<_>, start: usize, end: usize| {
        if let Some(rank) = ranks.get(&piece[start..end]) {
            pairs.push(Reverse((*rank, start, end)));
        }
    };
    for start in 0..piece.len().saturating_sub(1) {
        offer(&mut pairs, start, start + 2);
    }
    let mut parts = piece.len();
    while let Some(Reverse((_, start, end))) = pairs.pop() {
        let middle = ends[start];
        if middle == 0 || middle >= end || ends[middle] != end {
            continue;
        }
        ends[start] = end;
        ends[middle] = 0;
        starts[end - 1] = start;
        parts -= 1;
        if end < piece.len() {
            offer(&mut pairs, start, ends[end]);
        }
        if start > 0 {
            offer(&mut pairs, starts[start - 1], end);
        }
    }
    parts
}

#[cfg(test)]
mod tests {
    use super::count_tokens;

    #[test]
    fn text_counts_the_same_tokens_as_every_installed_version() {
        let cases = [
            ("hello world", 2),
            ("Mañana llega el paquete a las 9:30, ¿puedes recibirlo?", 19),
            ("答えは「はい」です。明日の午後三時に会いましょう。", 18),
            ("Привет, как дела?", 6),
            (
                "{\"kind\":\"message\",\"bubbles\":[{\"text\":\"answer\"}]}",
                14,
            ),
            (
                "fn main() {\n    let x = 12345678;\n\n\n    println!(\"{x}\");  \n}\t\t",
                22,
            ),
            ("I'LL don't we've   three   spaces ", 10),
            ("👩\u{200d}👩\u{200d}👧 🇨🇱 e\u{301}", 14),
            (&"answer ".repeat(500), 501),
            (&"a".repeat(3000), 375),
            ("https://example.com/a/b?c=1&d=%20 --\r\n\r\nx", 17),
            (" ", 1),
            ("\n", 1),
        ];
        for (text, tokens) in cases {
            assert_eq!(count_tokens(text), tokens, "{text:.40}");
        }
    }
}
