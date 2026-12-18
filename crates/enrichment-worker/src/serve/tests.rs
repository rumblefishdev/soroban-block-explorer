use std::time::Duration;

use aws_sdk_sqs::config::{BehaviorVersion, Credentials, Region};
use enrichment_shared::nft_token_uri::NftTokenUriFetcher;
use enrichment_shared::sep1::Sep1Fetcher;
use wiremock::matchers::{body_string_contains, header};
use wiremock::{Mock, MockServer, ResponseTemplate};

use super::*;

#[test]
fn the_pause_doubles_up_to_a_minute() {
    let pauses: Vec<u64> = (1..=7).map(|n| retry_pause(n).as_secs()).collect();
    assert_eq!(pauses, [5, 10, 20, 40, 60, 60, 60]);
    assert_eq!(retry_pause(u32::MAX), RETRY_PAUSE_MAX);
}

#[test]
fn a_message_out_of_time_is_left_for_redelivery() {
    assert!(!acknowledge("m-1", Err(timed_out())));
}

// A message must be worked well inside the visibility timeout the queue gives
// it (180 s, `compute-stack.ts`), or it is delivered again mid-work.
#[test]
fn one_message_fits_the_visibility_timeout() {
    assert!(RECEIVE_TIMEOUT + MESSAGE_TIMEOUT + DELETE_TIMEOUT < Duration::from_secs(180));
}

fn state() -> WorkerState {
    WorkerState {
        // Never reached: the bodies below fail before any query.
        client: clickhouse::Client::default(),
        sep1: Sep1Fetcher::new().expect("sep1"),
        nft_token_uri: NftTokenUriFetcher::with_rpc_url("http://unused".to_owned()).expect("nft"),
    }
}

fn queue(endpoint: &str) -> Queue {
    let config = aws_sdk_sqs::Config::builder()
        .behavior_version(BehaviorVersion::latest())
        .region(Region::new("eu-central-1"))
        .credentials_provider(Credentials::new("id", "secret", None, None, "test"))
        .endpoint_url(endpoint)
        .build();
    Queue {
        client: SqsClient::from_conf(config),
        url: format!("{endpoint}/000000000000/production-enrichment"),
    }
}

fn target(action: &str) -> wiremock::matchers::HeaderExactMatcher {
    header("x-amz-target", format!("AmazonSQS.{action}").as_str())
}

/// Wait until the server has seen `n` requests carrying `needle`.
async fn seen(server: &MockServer, needle: &str, n: usize) {
    for _ in 0..200 {
        let requests = server.received_requests().await.unwrap_or_default();
        let count = requests
            .iter()
            .filter(|r| String::from_utf8_lossy(&r.body).contains(needle))
            .count();
        if count >= n {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("never saw {n} request(s) with {needle}");
}

#[tokio::test]
async fn a_malformed_message_is_deleted_and_the_loop_stops_when_asked() {
    let server = MockServer::start().await;
    Mock::given(target("ReceiveMessage"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "Messages": [{
                "MessageId": "m-1",
                "ReceiptHandle": "receipt-1",
                "Body": "{not json"
            }]
        })))
        .up_to_n_times(1)
        .mount(&server)
        .await;
    Mock::given(target("ReceiveMessage"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({})))
        .mount(&server)
        .await;
    Mock::given(target("DeleteMessage"))
        .and(body_string_contains("receipt-1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({})))
        .expect(1)
        .mount(&server)
        .await;

    let (ask_to_stop, stop) = watch::channel(false);
    let queue = queue(&server.uri());
    let state = state();
    let worker = run(&queue, &state, stop);
    tokio::pin!(worker);
    tokio::select! {
        () = &mut worker => panic!("run ended before it was asked to stop"),
        () = seen(&server, "receipt-1", 1) => {}
    }
    ask_to_stop.send(true).expect("send");
    timeout(Duration::from_secs(5), worker)
        .await
        .expect("run stops when asked");
}

#[tokio::test]
async fn a_stop_ends_a_long_poll_at_once() {
    let server = MockServer::start().await;
    Mock::given(target("ReceiveMessage"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(serde_json::json!({}))
                .set_delay(Duration::from_secs(20)),
        )
        .mount(&server)
        .await;

    let (ask_to_stop, stop) = watch::channel(false);
    let queue = queue(&server.uri());
    let state = state();
    let worker = run(&queue, &state, stop);
    tokio::pin!(worker);
    tokio::select! {
        () = &mut worker => panic!("run ended before it was asked to stop"),
        () = seen(&server, "production-enrichment", 1) => {}
    }
    ask_to_stop.send(true).expect("send");
    timeout(Duration::from_secs(2), worker)
        .await
        .expect("run stops during a long poll");
}
