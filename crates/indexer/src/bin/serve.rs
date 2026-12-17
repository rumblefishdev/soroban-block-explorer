//! The explorer's indexer as a service (task 0693): `indexer::serve` around
//! the same reconcile the Lambda runs, for mainnet on the box.
//!
//! Environment, all required unless marked — a missing value stops the start,
//! because every fallback here would write to the wrong place quietly:
//!
//! - `ENV_NAME` — the `Environment` dimension of `IngestionLagSeconds`.
//! - `STELLAR_NETWORK_PASSPHRASE` — mainnet's.
//! - `BUCKET_NAME` — the ledger bucket; `LEDGER_S3_ENDPOINT` (optional) names
//!   an S3-compatible store to read it from instead of AWS (path-style).
//! - `ENRICHMENT_QUEUE_URL` — where enrichment candidates go.
//! - `CLICKHOUSE_URL`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`,
//!   `CLICKHOUSE_DATABASE` — plain HTTP: the service reaches ClickHouse on the
//!   box's own network, not through Caddy.
//! - AWS region and credentials from the SDK's default chain.

use aws_sdk_s3::Client as S3Client;
use indexer::handler::enrichment_publish::Publisher;
use indexer::handler::ingestion_lag::{LagSink, MinuteLag};
use indexer::handler::reconcile::HandlerState;
use indexer::{handler, serve};
use tracing::info;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Without `RUST_LOG` the default filter passes only ERROR (lore-0455).
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .json()
        .init();

    let env_name = required("ENV_NAME")?;
    let bucket = required("BUCKET_NAME")?;
    handler::process::init_network_id().map_err(|e| format!("network_id init failed: {e}"))?;
    xdr_parser::public_archive::check_configured_archive()?;
    serve::check_reads_own_bucket(
        &bucket,
        xdr_parser::public_archive::configured_archive_prefix().as_deref(),
    )?;

    // Named explicitly, as operator tools must: this identity is not confined
    // to one database by a certificate.
    db_clickhouse::operator_database(std::env::var("CLICKHOUSE_DATABASE").ok())?;
    // `Config::from_env` falls back to a local server and the `default` user.
    for name in ["CLICKHOUSE_URL", "CLICKHOUSE_USER", "CLICKHOUSE_PASSWORD"] {
        required(name)?;
    }
    let ch_config = db_clickhouse::Config::from_env();
    let ch_client = db_clickhouse::client(&ch_config);

    let aws_config = aws_config::load_defaults(aws_config::BehaviorVersion::latest()).await;
    let mut s3_config = aws_sdk_s3::config::Builder::from(&aws_config);
    let ledger_endpoint = std::env::var("LEDGER_S3_ENDPOINT")
        .ok()
        .filter(|e| !e.is_empty());
    if let Some(endpoint) = &ledger_endpoint {
        s3_config = s3_config.endpoint_url(endpoint).force_path_style(true);
    }

    let lag = MinuteLag::default();
    let state = HandlerState {
        s3_client: S3Client::from_conf(s3_config.build()),
        bucket,
        key_prefix: String::new(),
        enrichment_publisher: Publisher::from_env(
            aws_sdk_sqs::Client::new(&aws_config),
            ch_client.clone(),
        )?,
        ch_client,
        classification_cache: domain::ClassificationCache::new(),
        pacer: None,
        lag: LagSink::Minutes(lag.clone()),
    };

    info!(
        env_name = %env_name,
        bucket = %state.bucket,
        ledger_endpoint = ledger_endpoint.as_deref().unwrap_or("aws"),
        clickhouse_url = %ch_config.url,
        clickhouse_user = %ch_config.user,
        clickhouse_database = %ch_config.database,
        "indexer serve — starting"
    );

    let lag_sender = tokio::spawn(serve::send_lag_each_interval(
        aws_sdk_cloudwatch::Client::new(&aws_config),
        env_name,
        lag,
    ));
    // Neither returns. The sender can only end by panicking; then the process
    // ends too, rather than index on with a silent alarm.
    tokio::select! {
        ended = lag_sender => Err(format!("the lag sender ended: {ended:?}").into()),
        never = serve::run(&state) => never,
    }
}

fn required(name: &str) -> Result<String, String> {
    std::env::var(name)
        .ok()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| format!("{name} is not set"))
}
