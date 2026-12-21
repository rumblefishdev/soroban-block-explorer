//! Paid twins of three data routes: a caller with no API key and no browser
//! pays USDC for one request through x402 and gets the answer (task 0682; the
//! design is stellar-x402's task 0041).
//!
//! | Route                                              | Twin of                                     |
//! | -------------------------------------------------- | ------------------------------------------- |
//! | `GET /x402/v1/transactions/{hash}`                 | `GET /v1/transactions/{hash}`               |
//! | `GET /x402/v1/contracts/{contract_id}/events`      | `GET /v1/contracts/{contract_id}/events`    |
//! | `GET /x402/v1/contracts/{contract_id}/interface`   | `GET /v1/contracts/{contract_id}/interface` |
//!
//! Each is the keyed route's own handler behind the `stellar-x402` crate's
//! payment layer. Without a payment the layer answers `402` with the terms and
//! the handler does not run. With one, the facilitator verifies it, the handler
//! runs, and only an answer below `400` is settled. The keyed routes answer
//! `200` with nothing in it in three cases, and nobody pays for those:
//! [`sold`] turns an answer marked [`Nothing`] into a `4xx` or `5xx` first.
//!
//! [`mount`] adds the routes after the auth gate's layer and before the
//! edge-secret lock's: no key and no session is asked for, and a buyer still
//! has to come through Cloudflare. They exist only when `X402_PAY_TO` is set
//! and `X402_NETWORK` is the network this deployment indexes
//! ([`Settings::from_env`]): data of one network is never sold for the other's
//! USDC.
//!
//! The facilitator is asked on the first paid-route request, never at cold
//! start (`PaymentGate::lazy`), so an outage costs the rest of the API
//! nothing. What a paid route answers in one depends on the instance:
//! - before its first successful `/supported` read, every request to a paid
//!   route is a `5xx` (`500` refused, `502` after the 5 s read times out);
//! - after it the answer is kept for the instance's life, whatever it lists
//!   (`{}` parses too: a facilitator fixed in place leaves a warm instance
//!   answering `500` until it is recycled). Unpaid requests still get `402`
//!   terms, and a `/verify` or `/settle` that cannot reach the facilitator
//!   gets `402` too (as `@x402/express`); only a timeout or an unreadable
//!   answer is a `502`. A `/settle` that fails in transport after the
//!   facilitator received it is a `402 settlement_failed` while the transfer
//!   may land.
//!
//! So the 5xx alarm sees an outage only on cold instances; the facilitator's
//! own alarms (stellar-x402) watch it.

use std::convert::Infallible;
use std::time::Duration;

use axum::Router;
use axum::http::{HeaderValue, StatusCode, Uri};
use axum::response::Response;
use axum::routing::{MethodRouter, get};
use db_clickhouse::mtls::{MtlsError, fetch_secret_string};
use serde_json::json;
use stellar_x402::axum::{PaidRoute, PaymentEvent, PaymentGate};
use stellar_x402::{Facilitator, Listing, Network, Price};

use crate::common::{cache_control, errors};
use crate::config::AppConfig;
use crate::contracts::handlers::{get_interface, list_events};
use crate::state::AppState;
use crate::transactions::handlers::get_transaction;

/// The longest ONE call to the facilitator may take; the crate has no deadline
/// for the whole request. `/supported` (5 s, once), `/verify`, the handler,
/// `/settle` and a second `/settle` after `settlement_pending` can together
/// pass API Gateway's 29 s: the buyer then gets `504` while the Lambda (30 s)
/// keeps settling and the payment may land, and the same `PAYMENT-SIGNATURE`
/// cannot fetch the answer again. A settlement takes about 6 s, so this is the
/// slow tail, accepted on testnet (decision 13); pubnet waits for one deadline
/// (the task's Future Work).
const FACILITATOR_TIMEOUT: Duration = Duration::from_secs(25);

type Error = Box<dyn std::error::Error + Send + Sync>;

/// The paid routes' settings.
#[derive(Clone)]
pub struct Settings {
    /// The Stellar account that is paid. The service holds no key for it.
    pub pay_to: String,
    /// The network the USDC is paid on: the one this deployment indexes.
    pub network: Network,
    pub facilitator_url: String,
    /// USD for one request, as a decimal.
    pub price_usd: String,
    /// Sent to the facilitator's `/verify` and `/settle` as
    /// `Authorization: Bearer`. `None` = no such header. A secret: on the
    /// Lambda from Secrets Manager ([`with_key_from_secret`]), in a local run
    /// from `X402_API_KEY`.
    pub api_key: Option<String>,
}

/// Says whether an API key is set, never the key: debug output ends up in logs.
impl std::fmt::Debug for Settings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Settings")
            .field("pay_to", &self.pay_to)
            .field("network", &self.network)
            .field("facilitator_url", &self.facilitator_url)
            .field("price_usd", &self.price_usd)
            .field("api_key", &self.api_key.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

impl Settings {
    /// The settings from the environment. `None` without `X402_PAY_TO`, and,
    /// with an error logged, when the settings name another network than
    /// `STELLAR_NETWORK_PASSPHRASE`'s or `X402_API_KEY` cannot be sent in a
    /// header: the paid routes then do not exist.
    pub fn from_env() -> Option<Self> {
        let var = |name: &str| std::env::var(name).unwrap_or_default();
        match Self::read(
            &var("X402_PAY_TO"),
            &var("X402_NETWORK"),
            &var("STELLAR_NETWORK_PASSPHRASE"),
            &var("X402_FACILITATOR_URL"),
            &var("X402_PRICE_USD"),
            &var("X402_API_KEY"),
        ) {
            Ok(settings) => settings,
            Err(error) => {
                tracing::error!(%error, "x402: a setting is wrong, the paid routes are not served");
                None
            }
        }
    }

    /// [`Self::from_env`] over its six values; an empty one is unset.
    fn read(
        pay_to: &str,
        network: &str,
        passphrase: &str,
        facilitator_url: &str,
        price_usd: &str,
        api_key: &str,
    ) -> Result<Option<Self>, String> {
        let or = |value: &str, default: &str| match value.trim() {
            "" => default.to_owned(),
            value => value.to_owned(),
        };
        if pay_to.trim().is_empty() {
            return Ok(None);
        }
        let network = match or(network, "stellar:testnet").as_str() {
            "stellar:testnet" => Network::Testnet,
            "stellar:pubnet" => Network::Pubnet,
            other => return Err(format!("X402_NETWORK is {other:?}")),
        };
        let indexed = match passphrase.trim() {
            "Test SDF Network ; September 2015" => Network::Testnet,
            "Public Global Stellar Network ; September 2015" => Network::Pubnet,
            other => return Err(format!("no x402 network for the passphrase {other:?}")),
        };
        if network != indexed {
            return Err(format!(
                "X402_NETWORK is {network} and this deployment indexes {indexed}"
            ));
        }
        let api_key = api_key_from("X402_API_KEY", api_key)?;
        Ok(Some(Self {
            pay_to: pay_to.trim().to_owned(),
            network,
            facilitator_url: or(facilitator_url, "https://x402-facilitator.sorobanscan.com"),
            price_usd: or(price_usd, "0.001"),
            api_key,
        }))
    }
}

/// The API key from the text `source` holds, a variable or a secret; an empty
/// one is unset. A key that cannot be sent in a header is an error: every
/// payment would fail on it. The error, which is logged, names the source and
/// never the key.
fn api_key_from(source: &str, text: &str) -> Result<Option<String>, String> {
    match text.trim() {
        "" => Ok(None),
        key if HeaderValue::from_str(key).is_err() => Err(format!(
            "the API key in {source} cannot be sent in a header"
        )),
        key => Ok(Some(key.to_owned())),
    }
}

/// The settings with the API key from the Secrets Manager secret `name`, whose
/// whole text is the key: on the Lambda no secret value is an environment
/// variable. Without a name, as in a local run, they stay as they are.
///
/// Any failed read is an error, and the Lambda does not start on it: without
/// the key the facilitator refuses every payment, and the next start reads it
/// again. The extension answers a throttled read and a missing secret with the
/// same status, so the secret must exist before the Lambda is deployed.
///
/// A key that cannot be sent in a header removes the paid routes, as in
/// [`Settings::from_env`].
pub async fn with_key_from_secret(
    settings: Option<Settings>,
    name: Option<String>,
) -> Result<Option<Settings>, MtlsError> {
    let Some(mut settings) = settings else {
        return Ok(None);
    };
    let Some(name) = name else {
        return Ok(Some(settings));
    };
    let text = fetch_secret_string(&name).await?;
    match api_key_from(&name, &text) {
        Ok(key) => settings.api_key = key,
        Err(error) => {
            tracing::error!(%error, "x402: a setting is wrong, the paid routes are not served");
            return Ok(None);
        }
    }
    Ok(Some(settings))
}

/// `router` with the paid routes, when there are settings and they are valid.
///
/// A wrong address, price or facilitator URL is logged and leaves `router` as
/// it was: the rest of the API must start whatever is wrong here. The routes
/// are added one by one with `Router::route`, not merged as a router, which
/// would replace the fallback the layers before this call already wrap.
pub fn mount(router: Router, config: &AppConfig, state: AppState) -> Router {
    let Some(settings) = &config.x402 else {
        return router;
    };
    match routes(settings, &config.base_url, state) {
        Ok(paid) => paid
            .into_iter()
            .fold(router, |router, (path, route)| router.route(path, route)),
        Err(error) => {
            tracing::error!(%error, "x402: a setting is wrong, the paid routes are not served");
            router
        }
    }
}

/// The three paid routes, each behind its price.
fn routes(
    settings: &Settings,
    base_url: &str,
    state: AppState,
) -> Result<[(&'static str, MethodRouter); 3], Error> {
    let mut facilitator =
        Facilitator::new(&settings.facilitator_url)?.with_timeout(FACILITATOR_TIMEOUT);
    if let Some(key) = &settings.api_key {
        facilitator = facilitator.with_api_key(key);
    }
    // The 402 and the catalog's listing name each route by the public address.
    let gate = PaymentGate::lazy(facilitator)
        .base_url(base_url)
        .on_event(log);
    let paid = |route: MethodRouter<AppState>,
                description: &str,
                listing: Listing|
     -> Result<MethodRouter, Error> {
        let price = gate
            .charge(
                settings.network,
                &settings.pay_to,
                Price::usdc(&settings.price_usd)?,
            )?
            .description(description)
            .mime_type("application/json")
            .listing(listing);
        Ok(sell(route, price, state.clone()))
    };

    let transaction = Listing::query(json!({})).output(json!({
        "hash": "6bd72a6ef6a77a7dc08e501bd4849b6c28ad88cceabb51a4fd105673949412a2",
        "ledger_sequence": 1234567,
        "source_account": "GAZQTB6FZ6O7GPATG3OXCV5PPI3Y62RVF7GEKXF3P53VJPLKLBQSZFKG",
        "successful": true,
        "operation_count": 1,
        "has_soroban": true,
        "heavy_fields_status": "ok"
    }));
    let events = Listing::query(json!({ "limit": 20 })).output(json!({
        "data": [{
            "id": "0005302408224710656-0000000001",
            "transaction_hash": "6bd72a6ef6a77a7dc08e501bd4849b6c28ad88cceabb51a4fd105673949412a2",
            "ledger_sequence": 1234567,
            "successful": true,
            "event_type": "contract",
            "topics": [{ "type": "sym", "value": "transfer" }],
            "data": { "type": "i128", "value": "10000" }
        }],
        "page": { "next_cursor": null, "prev_cursor": null, "limit": 20 }
    }));
    let interface = Listing::query(json!({})).output(json!({
        "contract_id": "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
        "wasm_hash": "a41fc53d6753b6c04eb15b021c55052366a4c8e0e21bc72700f461264ec1350e",
        "interface_metadata": {
            "functions": [{
                "name": "balance",
                "doc": "",
                "inputs": [{ "name": "id", "type_name": "Address" }],
                "outputs": ["i128"]
            }],
            "wasm_byte_len": 12345
        }
    }));

    Ok([
        (
            "/x402/v1/transactions/{hash}",
            paid(
                get(get_transaction),
                "A Stellar transaction with its decoded operations, events and invocation tree",
                transaction,
            )?,
        ),
        (
            "/x402/v1/contracts/{contract_id}/events",
            paid(
                get(list_events),
                "The events a Soroban contract emitted, decoded, newest first, in pages",
                events,
            )?,
        ),
        (
            "/x402/v1/contracts/{contract_id}/interface",
            paid(
                get(get_interface),
                "The public functions of a Soroban contract, with their parameter and return types",
                interface,
            )?,
        ),
    ])
}

/// What happened to a payment, for the logs. The transaction's hash and the
/// facilitator's reason codes only: a payer's payment is never logged.
fn log(event: &PaymentEvent<'_>) {
    match event {
        PaymentEvent::Settled(settled) => {
            let catalog = settled
                .extension_responses
                .as_ref()
                .and_then(|answers| answers.get("bazaar"));
            tracing::info!(transaction = %settled.transaction, ?catalog, "x402: payment settled");
        }
        // Still pending after the crate's second `/settle`: the transaction
        // was sent and may land, and the buyer got no answer.
        PaymentEvent::SettleRefused(settled)
            if settled.error_reason.as_deref() == Some("settlement_pending")
                && !settled.transaction.is_empty() =>
        {
            tracing::error!(
                transaction = %settled.transaction,
                "x402: the payment was sent and may still land; the buyer got no answer"
            );
        }
        PaymentEvent::SettleRefused(settled) => tracing::warn!(
            reason = ?settled.error_reason,
            transaction = %settled.transaction,
            "x402: the route answered and the payment was not settled"
        ),
        PaymentEvent::VerifyRefused(verified) => {
            tracing::info!(reason = ?verified.invalid_reason, "x402: payment refused");
        }
        PaymentEvent::FacilitatorFailed(error) => {
            tracing::error!(%error, "x402: the facilitator failed");
        }
        PaymentEvent::Unsupported(network) => tracing::error!(
            %network,
            "x402: the facilitator does not settle on X402_NETWORK, every paid request is 500"
        ),
        _ => {}
    }
}

/// Marks a keyed route's `200` as having nothing in it; the values are the
/// status and the code the paid twin answers in its place. The keyed route
/// itself ignores it: a response extension is never sent.
#[derive(Clone, Copy)]
pub(crate) struct Nothing(pub(crate) StatusCode, pub(crate) &'static str);

/// `route` behind `price`. The payment layer goes on last, so it is the
/// outermost: an unpaid request is answered before the handler runs, and
/// [`sold`] has turned an answer marked [`Nothing`] into an error before the
/// layer decides whether to settle.
fn sell<S>(route: MethodRouter<S>, price: PaidRoute, state: S) -> MethodRouter
where
    S: Clone + Send + Sync + 'static,
{
    route
        .layer::<_, Infallible>(axum::middleware::map_response(sold))
        .route_layer(price)
        .with_state(state)
}

/// The keyed route's answer, as the paid twin sends it: an error in place of
/// an answer marked [`Nothing`], so the payment layer does not settle, and
/// never stored by a cache, since the next caller has not paid.
async fn sold(uri: Uri, mut response: Response) -> Response {
    if let Some(Nothing(status, code)) = response.extensions().get::<Nothing>().copied() {
        // A `5xx` is counted by the 5xx alarm, whose runbook accounts for each
        // one with `level="ERROR"`.
        if status.is_server_error() {
            tracing::error!(%status, code, path = uri.path(), "x402: a paid route had nothing to sell");
        }
        return errors::refusal(
            status,
            code,
            "there is no data to sell for this request, so nothing was charged",
        );
    }
    cache_control::attach(&mut response, cache_control::NO_STORE);
    response
}

#[cfg(test)]
mod tests;
