//! The explorer's indexer as a service (task 0693): `indexer::serve` around
//! the same reconcile the Lambda runs, for mainnet on the box.
//!
//! Environment, all required unless marked — a missing value stops the start,
//! because every fallback here would write to the wrong place quietly:
//!
//! - `ENV_NAME` — the `Environment` dimension of `IngestionLagSeconds`.
//! - `STELLAR_NETWORK_PASSPHRASE` — mainnet's.
//! - `BUCKET_NAME` — the ledger bucket; `LEDGER_S3_ENDPOINT` (optional) names
//!   an S3-compatible store to read it from instead of AWS (path-style). With
//!   it, `LEDGER_S3_ACCESS_KEY_ID` and `LEDGER_S3_SECRET_ACCESS_KEY` are
//!   required: that store has its own keys, and the AWS identity below still
//!   signs the SQS and CloudWatch calls.
//! - `ENRICHMENT_QUEUE_URL` — where enrichment candidates go.
//! - `CLICKHOUSE_URL`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`,
//!   `CLICKHOUSE_DATABASE` — plain HTTP: the service reaches ClickHouse on the
//!   box's own network, not through Caddy.
//! - AWS region and credentials from the SDK's default chain. The region is
//!   required too: without one, every SQS and CloudWatch call fails.
//!
//! SIGTERM ends it after the file it is on (`serve::run`).

use aws_sdk_s3::Client as S3Client;
use indexer::handler::enrichment_publish::Publisher;
use indexer::handler::ingestion_lag::{LagSink, MinuteLag};
use indexer::handler::reconcile::HandlerState;
use indexer::{handler, serve};
use tokio::signal::unix::{SignalKind, signal};
use tracing::info;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    // Without `RUST_LOG` the default filter passes only ERROR (lore-0455).
    // `aws_config` logs the access key id it loaded at INFO.
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,aws_config=warn".into()),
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
    if aws_config.region().is_none() {
        return Err("AWS region is not set (AWS_REGION)".into());
    }
    let mut s3_config = aws_sdk_s3::config::Builder::from(&aws_config);
    let ledger_endpoint = std::env::var("LEDGER_S3_ENDPOINT")
        .ok()
        .filter(|e| !e.is_empty());
    if let Some(endpoint) = &ledger_endpoint {
        s3_config = s3_config
            .endpoint_url(endpoint)
            .force_path_style(true)
            .credentials_provider(aws_sdk_s3::config::Credentials::new(
                required("LEDGER_S3_ACCESS_KEY_ID")?,
                required("LEDGER_S3_SECRET_ACCESS_KEY")?,
                None,
                None,
                "LEDGER_S3_ACCESS_KEY_ID",
            ));
    }

    let (ask_to_stop, stop) = tokio::sync::watch::channel(false);
    let mut sigterm = signal(SignalKind::terminate())?;
    tokio::spawn(async move {
        sigterm.recv().await;
        info!("SIGTERM — stopping after the current file");
        // The receiver lives in `state`; a failed send means it is gone.
        let _ = ask_to_stop.send(true);
    });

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
        stop,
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
    // The sender can only end by panicking; then the process ends too, rather
    // than index on with a silent alarm. `run` returns only when asked to stop.
    tokio::select! {
        ended = lag_sender => Err(format!("the lag sender ended: {ended:?}").into()),
        () = serve::run(&state) => {
            info!("indexer serve — stopped");
            Ok(())
        }
    }
}

fn required(name: &str) -> Result<String, String> {
    std::env::var(name)
        .ok()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| format!("{name} is not set"))
}
