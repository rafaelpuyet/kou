//! Per-address pairing budget persisted in the push store.
use rusqlite::{OptionalExtension, params};

use super::{
    DeviceStore, MAX_PAIR_ATTEMPTS, PAIR_STRIKE_TTL_MS, PAIR_WINDOW_MS, PairAttempt, hash,
};
use crate::storage::StorageError;

impl DeviceStore {
    /// One pairing request against the persisted per-address budget; addresses are hashed.
    pub fn consume_pair_attempt(&self, key: &str, now: i64) -> Result<PairAttempt, StorageError> {
        let key_hash = hash(key);
        self.with(|db| {
            let row: Option<(i64, i64, i64, i64)> = db
                .query_row(
                    "SELECT window_ends, attempts, strikes, updated_at FROM push_pair_limits WHERE key_hash = ?1",
                    [&key_hash],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .optional()?;
            let (mut strikes, mut window_ends, mut attempts) = match row {
                Some((window_ends, attempts, strikes, updated_at))
                    if now - updated_at < PAIR_STRIKE_TTL_MS =>
                {
                    (strikes, window_ends, attempts)
                }
                _ => (0, 0, 0),
            };
            if window_ends == 0 || now >= window_ends {
                window_ends = now + PAIR_WINDOW_MS * 2_i64.pow(strikes.clamp(0, 4) as u32);
                attempts = 0;
            }
            let outcome = if attempts >= MAX_PAIR_ATTEMPTS {
                strikes = (strikes + 1).min(4);
                PairAttempt::Refused {
                    retry_after_seconds: ((window_ends - now) as f64 / 1000.0).ceil() as i64,
                }
            } else {
                attempts += 1;
                PairAttempt::Allowed
            };
            db.execute(
                "INSERT INTO push_pair_limits(key_hash, window_ends, attempts, strikes, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(key_hash) DO UPDATE SET
                   window_ends = excluded.window_ends, attempts = excluded.attempts,
                   strikes = excluded.strikes, updated_at = excluded.updated_at",
                params![key_hash, window_ends, attempts, strikes, now],
            )?;
            Ok(outcome)
        })
    }

    pub fn cleanup_pair_limits(&self, now: i64) -> Result<usize, StorageError> {
        self.with(|db| {
            let removed = db.execute(
                "DELETE FROM push_pair_limits WHERE updated_at <= ?1",
                [now - PAIR_STRIKE_TTL_MS],
            )?;
            Ok(removed)
        })
    }
}
