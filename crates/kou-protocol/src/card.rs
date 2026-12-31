//! Card number and expiry checks shared by the server and its clients.
use serde::{Deserialize, Serialize};

/// Length and check digit: it catches a mistyped number, not a card that does not exist.
pub fn valid_card_number(number: &str) -> bool {
    let digits: String = number
        .chars()
        .filter(|ch| *ch != ' ' && *ch != '-')
        .collect();
    if !(12..=19).contains(&digits.len())
        || !digits.bytes().all(|byte| byte.is_ascii_digit())
        || digits.bytes().all(|byte| byte == b'0')
    {
        return false;
    }
    let sum: u32 = digits
        .bytes()
        .rev()
        .enumerate()
        .map(|(index, byte)| {
            let digit = u32::from(byte - b'0');
            let value = digit * if index % 2 == 0 { 1 } else { 2 };
            if value > 9 { value - 9 } else { value }
        })
        .sum();
    sum.is_multiple_of(10)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct CardExpiry {
    pub month: u32,
    pub year: u32,
}

/// MM/YY or MM/YYYY.
pub fn parse_card_expiry(raw: &str) -> Option<CardExpiry> {
    let (left, right) = raw.trim().split_once('/')?;
    let left = left.trim_end_matches(char::is_whitespace);
    let right = right.trim_start_matches(char::is_whitespace);
    if left.is_empty()
        || left.len() > 2
        || !left.bytes().all(|byte| byte.is_ascii_digit())
        || !(right.len() == 2 || right.len() == 4)
        || !right.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    let month: u32 = left.parse().ok()?;
    if !(1..=12).contains(&month) {
        return None;
    }
    let digits: u32 = right.parse().ok()?;
    let year = if right.len() == 2 {
        2000 + digits
    } else {
        digits
    };
    Some(CardExpiry { month, year })
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let month_prime = (month + 9) % 12;
    let day_of_year = (153 * month_prime + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

/// A card is good until its month ends, anywhere in the world.
pub fn card_expired(expiry: CardExpiry, now_ms: i64) -> bool {
    // Matches Date.UTC(year, month, 2) with the zero-based JavaScript month.
    let total_months = i64::from(expiry.year) * 12 + i64::from(expiry.month);
    let year = total_months.div_euclid(12);
    let month = total_months.rem_euclid(12) + 1;
    let deadline = days_from_civil(year, month, 2) * 86_400_000;
    now_ms >= deadline
}

/// Current time check for callers that do not supply a clock.
pub fn card_expired_now(expiry: CardExpiry) -> bool {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0);
    card_expired(expiry, now)
}
