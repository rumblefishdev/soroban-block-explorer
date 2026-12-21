//! The enrichment worker as a service (task 0695): `enrichment_worker::serve`
//! around the same per-message handling the Lambda runs, on the box.
//!
//! Environment, all required — a missing value stops the start, because a
//! fallback would read or write the wrong place quietly:
//!
//! - `ENRICHMENT_QUEUE_URL` — the queue the indexer fills.
//! - `CLICKHOUSE_URL`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`,
//!   `CLICKHOUSE_DATABASE` — plain HTTP: the service reaches ClickHouse on the
//!   box's own network, not through Caddy, as the indexer's `serve` does.
//! - `SOROBAN_RPC_URLS` — the network's RPC pool, for NFT `token_uri()`.
//! - AWS region and credentials from the SDK's default chain.
//!
//! `IPFS_GATEWAY_BASES` is optional, as for the Lambda.
//!
//! SIGTERM ends it after the message it is on (`serve::run`).

use enrichment_shared::nft_token_uri::NftTokenUriFetcher;
use enrichment_shared::sep1::Sep1Fetcher;
use enrichment_worker::WorkerState;
use enrichment_worker::serve::{self, Queue};
use tokio::signal::unix::{SignalKind, signal};
use tracing::info;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    // Without `RUST_LOG` the default filter passes only ERROR (lore-0455).
    // `aws_config` logs the access key id it loaded at INFO.
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,aws_config=warn".into()),
        )
        .json()
        .init();

    let queue_url = required("ENRICHMENT_QUEUE_URL")?;
    // Named explicitly: this identity is not confined to one database by a
    // certificate, as the Lambda's is.
    db_clickhouse::operator_database(std::env::var("CLICKHOUSE_DATABASE").ok())?;
    // `Config::from_env` falls back to a local server and the `default` user.
    for name in ["CLICKHOUSE_URL", "CLICKHOUSE_USER", "CLICKHOUSE_PASSWORD"] {
        required(name)?;
    }
    let ch_config = db_clickhouse::Config::from_env();
    let state = WorkerState {
        client: db_clickhouse::client(&ch_config),
        sep1: Sep1Fetcher::with_cache_ttl(serve::SEP1_CACHE_TTL)?,
        nft_token_uri: NftTokenUriFetcher::new()?,
    };

    let aws_config = aws_config::load_defaults(aws_config::BehaviorVersion::latest()).await;
    if aws_config.region().is_none() {
        return Err("no AWS region: set AWS_REGION".into());
    }
    let queue = Queue {
        client: aws_sdk_sqs::Client::new(&aws_config),
        url: queue_url,
    };

    let (ask_to_stop, stop) = tokio::sync::watch::channel(false);
    let mut sigterm = signal(SignalKind::terminate())?;
    tokio::spawn(async move {
        sigterm.recv().await;
        info!("SIGTERM — stopping after the current message");
        // The receiver lives in `run`; a failed send means it is gone.
        let _ = ask_to_stop.send(true);
    });

    info!(
        queue_url = %queue.url,
        clickhouse_url = %ch_config.url,
        clickhouse_user = %ch_config.user,
        clickhouse_database = %ch_config.database,
        "enrichment-worker serve — starting"
    );
    serve::run(&queue, &state, stop).await;
    info!("enrichment-worker serve — stopped");
    Ok(())
}

fn required(name: &str) -> Result<String, String> {
    std::env::var(name)
        .ok()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| format!("{name} is not set"))
}
