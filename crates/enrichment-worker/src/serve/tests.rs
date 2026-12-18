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

/// For bodies that fail before any query: nothing listens behind it.
fn state() -> WorkerState {
    state_over("http://unused", "http://unused")
}

fn state_over(clickhouse: &str, rpc: &str) -> WorkerState {
    WorkerState {
        client: clickhouse::Client::default()
            .with_url(clickhouse)
            .with_compression(clickhouse::Compression::None),
        sep1: Sep1Fetcher::new().expect("sep1"),
        nft_token_uri: NftTokenUriFetcher::with_rpc_url(rpc.to_owned()).expect("nft"),
    }
}

const NFT_BODY: &str = r#"{"kind":"nft_token_uri","contract_id":1,"token_id":"1"}"#;

/// A queue that hands out [`NFT_BODY`] at every receive and fails the test
/// when the message is deleted.
async fn queue_whose_message_must_stay() -> MockServer {
    let server = MockServer::start().await;
    Mock::given(target("ReceiveMessage"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
            "Messages": [{
                "MessageId": "m-1",
                "ReceiptHandle": "receipt-1",
                "Body": NFT_BODY
            }]
        })))
        .mount(&server)
        .await;
    Mock::given(target("DeleteMessage"))
        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({})))
        .expect(0)
        .mount(&server)
        .await;
    server
}

async fn answering(status: u16, body: Vec<u8>) -> MockServer {
    let server = MockServer::start().await;
    Mock::given(wiremock::matchers::any())
        .respond_with(ResponseTemplate::new(status).set_body_bytes(body))
        .mount(&server)
        .await;
    server
}

async fn receives(server: &MockServer) -> usize {
    let requests = server.received_requests().await.unwrap_or_default();
    requests
        .iter()
        .filter(|r| {
            r.headers
                .get("x-amz-target")
                .is_some_and(|t| t == "AmazonSQS.ReceiveMessage")
        })
        .count()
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
async fn a_clickhouse_error_keeps_the_message_and_slows_the_queue() {
    let sqs = queue_whose_message_must_stay().await;
    let clickhouse = answering(500, Vec::new()).await;

    let (_ask_to_stop, stop) = watch::channel(false);
    let queue = queue(&sqs.uri());
    let state = state_over(&clickhouse.uri(), "http://unused");
    let worked = timeout(Duration::from_secs(1), run(&queue, &state, stop)).await;

    assert!(worked.is_err(), "run ended before it was asked to stop");
    assert!(!clickhouse.received_requests().await.unwrap().is_empty());
    assert_eq!(receives(&sqs).await, 1, "the next message waits 5 s");
}

#[tokio::test]
async fn a_failed_fetch_keeps_the_message_and_does_not_slow_the_queue() {
    let sqs = queue_whose_message_must_stay().await;
    // The contract's address, as ClickHouse answers the lookup
    // (RowBinaryWithNamesAndTypes), then an RPC that is down for this call.
    let mut row = vec![1];
    for text in ["contract_strkey", "Nullable(String)"] {
        row.push(text.len() as u8);
        row.extend(text.as_bytes());
    }
    let contract = "CDA5FGE4LZP4S45LP6AJLWMLKWHVWMKFSIKVYEBSIYOB25NWLKCLL7RY";
    row.extend([0, contract.len() as u8]);
    row.extend(contract.as_bytes());
    let clickhouse = answering(200, row).await;
    let rpc = answering(503, Vec::new()).await;

    let (_ask_to_stop, stop) = watch::channel(false);
    let queue = queue(&sqs.uri());
    let state = state_over(&clickhouse.uri(), &rpc.uri());
    let worker = run(&queue, &state, stop);
    tokio::pin!(worker);
    tokio::select! {
        () = &mut worker => panic!("run ended before it was asked to stop"),
        () = seen(&sqs, "WaitTimeSeconds", 3) => {}
    }
    assert!(!rpc.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn a_message_out_of_time_slows_the_queue_and_a_panic_does_not() {
    let hung = timeout(Duration::ZERO, std::future::pending()).await;
    assert!(calls_for_a_pause(&hung));
    let panicking = catch_panic(async { panic!("a host answered 999") }).await;
    assert!(!calls_for_a_pause(&Ok(panicking)));
}

#[tokio::test]
async fn a_panic_is_a_transient_failure_of_its_message() {
    let panicking = catch_panic(async { panic!("a host answered 999") }).await;
    assert!(!acknowledge("m-1", panicking));
    assert!(acknowledge("m-1", catch_panic(async { Ok(()) }).await));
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
