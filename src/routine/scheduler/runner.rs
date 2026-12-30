use std::future::Future;
use std::pin::Pin;

use chrono::{DateTime, Local};

use super::super::model::RoutineJob;
use super::JobOutcome;

pub trait RoutineRunner: Send + Sync {
    fn run(
        &self,
        job: RoutineJob,
        scheduled_at: Option<DateTime<Local>>,
    ) -> Pin<Box<dyn Future<Output = JobOutcome> + Send + '_>>;
}

impl<F, Fut> RoutineRunner for F
where
    F: Fn(RoutineJob, Option<DateTime<Local>>) -> Fut + Send + Sync,
    Fut: Future<Output = JobOutcome> + Send + 'static,
{
    fn run(
        &self,
        job: RoutineJob,
        scheduled_at: Option<DateTime<Local>>,
    ) -> Pin<Box<dyn Future<Output = JobOutcome> + Send + '_>> {
        Box::pin(self(job, scheduled_at))
    }
}
