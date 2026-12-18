//! `serve`: the enrichment worker as a long-running service (task 0695).
//!
//! The Lambda is fed by an event source mapping; a service asks the queue
//! itself. What happens to a message does not change: [`handle_body`], then a
//! delete when [`acknowledge`] says so. A message left undeleted comes back
//! after the queue's visibility timeout and reaches the DLQ after its
//! `maxReceiveCount` deliveries, both set on the queue, so the DLQ and its
//! alarm work as they did for the Lambda.

use std::time::Duration;

use aws_sdk_sqs::Client as SqsClient;
use aws_sdk_sqs::types::Message;
use tokio::sync::watch;
use tokio::time::timeout;
use tracing::{debug, error};

use crate::{RecordError, WorkerState, acknowledge, handle_body};
use enrichment_shared::enrich_and_persist::EnrichError;

/// Long poll: the most SQS allows. An empty queue costs three requests a
/// minute.
const WAIT_SECONDS: i32 = 20;

/// The longest one `ReceiveMessage` may take, past its long poll. No client
/// limits a request, so one that never answered would hold the loop.
const RECEIVE_TIMEOUT: Duration = Duration::from_secs(30);

/// The longest one message may take: the Lambda's function timeout. One
/// message per receive keeps that far under the queue's visibility timeout
/// (180 s), so a message is never delivered again while still being worked.
const MESSAGE_TIMEOUT: Duration = Duration::from_secs(30);

/// The longest one `DeleteMessage` may take.
const DELETE_TIMEOUT: Duration = Duration::from_secs(10);

/// Wait after a failure: a receive or delete that failed, or a message left
/// for redelivery. Doubled for each failure in a row, up to
/// [`RETRY_PAUSE_MAX`]: in a ClickHouse outage every message fails, and each
/// one taken spends one of its three deliveries.
const RETRY_PAUSE: Duration = Duration::from_secs(5);
const RETRY_PAUSE_MAX: Duration = Duration::from_secs(60);

pub struct Queue {
    pub client: SqsClient,
    pub url: String,
}

/// Work the queue until `stop` is set. A stop is taken while waiting for a
/// message, never while working one: at most [`MESSAGE_TIMEOUT`] plus
/// [`DELETE_TIMEOUT`] after SIGTERM. A receive dropped by the stop may have
/// taken a message; it comes back after the visibility timeout.
pub async fn run(queue: &Queue, state: &WorkerState, mut stop: watch::Receiver<bool>) {
    let mut failures_in_a_row = 0u32;
    loop {
        if *stop.borrow() {
            return;
        }
        let received = tokio::select! {
            received = timeout(RECEIVE_TIMEOUT, receive(queue)) => received,
            // `Err` is a dropped sender that never asked: keep waiting.
            Ok(_) = stop.wait_for(|asked| *asked) => return,
        };
        let went_well = match received {
            Ok(Ok(Some(message))) => work(queue, state, message).await,
            Ok(Ok(None)) => true,
            Ok(Err(e)) => {
                error!(error = %e, "receiving from the enrichment queue failed");
                false
            }
            Err(_) => {
                error!(
                    seconds = RECEIVE_TIMEOUT.as_secs(),
                    "receiving from the enrichment queue did not finish — abandoned"
                );
                false
            }
        };
        if went_well {
            failures_in_a_row = 0;
            continue;
        }
        failures_in_a_row += 1;
        tokio::select! {
            () = tokio::time::sleep(retry_pause(failures_in_a_row)) => {}
            Ok(_) = stop.wait_for(|asked| *asked) => return,
        }
    }
}

async fn receive(queue: &Queue) -> Result<Option<Message>, String> {
    let output = queue
        .client
        .receive_message()
        .queue_url(&queue.url)
        .max_number_of_messages(1)
        .wait_time_seconds(WAIT_SECONDS)
        .send()
        .await
        .map_err(|e| aws_sdk_sqs::error::DisplayErrorContext(&e).to_string())?;
    Ok(output.messages.unwrap_or_default().into_iter().next())
}

/// Handle one message and delete it if it is done with. Whether it all went
/// well: a message left for redelivery did not.
async fn work(queue: &Queue, state: &WorkerState, message: Message) -> bool {
    let message_id = message.message_id().unwrap_or("-");
    let outcome = timeout(MESSAGE_TIMEOUT, handle_body(message.body(), state))
        .await
        .unwrap_or_else(|_| Err(timed_out()));
    if !acknowledge(message_id, outcome) {
        return false;
    }
    let Some(receipt) = message.receipt_handle() else {
        error!(
            message_id,
            "message has no receipt handle — cannot delete it"
        );
        return false;
    };
    let delete = queue
        .client
        .delete_message()
        .queue_url(&queue.url)
        .receipt_handle(receipt)
        .send();
    // A message not deleted comes back and is enriched again: the side
    // tables keep the latest write, so that costs only the fetch.
    let failure = match timeout(DELETE_TIMEOUT, delete).await {
        Ok(Ok(_)) => {
            debug!(message_id, "message deleted");
            return true;
        }
        Ok(Err(e)) => aws_sdk_sqs::error::DisplayErrorContext(&e).to_string(),
        Err(_) => format!("no answer in {} s", DELETE_TIMEOUT.as_secs()),
    };
    error!(message_id, error = %failure, "deleting a handled message failed — it will come back");
    false
}

/// A message that ran out of time is transient, as a Lambda timeout was.
fn timed_out() -> RecordError {
    RecordError::Transient(EnrichError::Transient(format!(
        "no result in {} s",
        MESSAGE_TIMEOUT.as_secs()
    )))
}

/// The wait after the `failures_in_a_row`-th failure: 5, 10, 20, 40, 60 s.
fn retry_pause(failures_in_a_row: u32) -> Duration {
    let doublings = failures_in_a_row.saturating_sub(1).min(8);
    (RETRY_PAUSE * 2u32.pow(doublings)).min(RETRY_PAUSE_MAX)
}

#[cfg(test)]
mod tests;
