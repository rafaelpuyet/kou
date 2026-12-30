//! One glob -> regex for the codebase: path mode keeps `*` inside a segment; text mode lets `*`
//! match anything so shell patterns cover chained commands.
use regex::{Regex, RegexBuilder};

fn build(glob: &str, path_mode: bool) -> String {
    let star = if path_mode { "[^/]*" } else { ".*" };
    let question = if path_mode { "[^/]" } else { "." };
    let chars: Vec<char> = glob.chars().collect();
    let mut out = String::from("^");
    let mut index = 0;
    while index < chars.len() {
        let ch = chars[index];
        if ch == '*' {
            if chars.get(index + 1) == Some(&'*') {
                index += 1;
                if path_mode && chars.get(index + 1) == Some(&'/') {
                    out.push_str("(?:.*/)?");
                    index += 1;
                } else {
                    out.push_str(".*");
                }
            } else {
                out.push_str(star);
            }
        } else if ch == '?' {
            out.push_str(question);
        } else if "\\^$.|+()[]{}".contains(ch) {
            out.push('\\');
            out.push(ch);
        } else {
            out.push(ch);
        }
        index += 1;
    }
    out.push('$');
    out
}

pub fn glob_to_regex(glob: &str) -> Result<Regex, regex::Error> {
    RegexBuilder::new(&build(glob, true)).build()
}

pub fn glob_to_regex_text(glob: &str) -> Result<Regex, regex::Error> {
    RegexBuilder::new(&build(glob, false))
        .dot_matches_new_line(true)
        .build()
}
