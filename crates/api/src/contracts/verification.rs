//! `GET /v1/contracts/{id}/verification` (task 0639).
//!
//! Same shape as `/decompiled`: the contract's current Wasm hash comes from
//! our database (CAP-85 references resolved), the answer from an outside
//! service on request, nothing is stored, and the response carries a cache
//! header. The answer names the source archive; the browser downloads and
//! unpacks it when the Verified Code tab opens (task 0688).

use axum::Json;
use axum::extract::{Path, State};
use axum::response::{IntoResponse, Response};

use crate::common::{cache_control, errors, path};
use crate::openapi::schemas::ErrorEnvelope;
use crate::runtime_enrichment::source_verification::archive::{self, ArchiveError};
use crate::runtime_enrichment::source_verification::{
    self, VerificationStatus, VerifierResult, build_option, report_url,
};
use crate::state::AppState;

use super::dto::{BuildRecipe, SourceVerificationResponse, SourceVerifier, VerifiedSourceArchive};
use super::queries;

/// The verifier whose published archive the page may download, with that
/// archive, or `None` when no verifier publishes one. Every verifier that
/// verified the code keeps its own copy of the same bytes, so the first
/// usable copy is taken — and the recipe shown beside it comes from the same
/// verifier, never another's. When copies exist but none is usable, the
/// last refusal is the error.
fn archive_of(
    records: &[VerifierResult],
) -> Result<Option<(&VerifierResult, VerifiedSourceArchive)>, ArchiveError> {
    let mut last_err = None;
    for r in records {
        if r.status != "verified" {
            continue;
        }
        let (url, format) = match archive::pick(&r.verified_source_code_uris, &r.verifier.url) {
            Ok(Some(picked)) => picked,
            Ok(None) => continue,
            Err(e) => {
                last_err = Some(e);
                continue;
            }
        };
        let Some(sha256) = &r.source_sha256 else {
            last_err = Some(ArchiveError::MissingSha256(url));
            continue;
        };
        let published = VerifiedSourceArchive {
            url,
            // As published; compared without regard to case.
            sha256: sha256.clone(),
            format: format.to_owned(),
        };
        return Ok(Some((r, published)));
    }
    match last_err {
        Some(e) => Err(e),
        None => Ok(None),
    }
}

// ---------------------------------------------------------------------------
// GET /v1/contracts/{contract_id}/verification
// ---------------------------------------------------------------------------

/// What independent verifiers say about the contract's current Wasm.
///
/// Read from the verifier aggregator on request. `unavailable` on a network
/// without a verifier service; 404 for an unknown contract and for one
/// without Wasm.
#[utoipa::path(
    get,
    path = "/contracts/{contract_id}/verification",
    tag = "contracts",
    params(("contract_id" = String, Path, description = "Contract StrKey (C…, 56 chars), or the same contract with a sub-account id (W…, 69 chars, CAP-0084)")),
    responses(
        (status = 200, description = "Verification status", body = SourceVerificationResponse),
        (status = 400, description = "Invalid contract_id", body = ErrorEnvelope),
        (status = 404, description = "Contract not found, or no WASM", body = ErrorEnvelope),
        (status = 500, description = "Verification service unreadable or archive unusable", body = ErrorEnvelope),
    ),
)]
pub async fn get_verification(
    State(state): State<AppState>,
    Path(contract_id): Path<String>,
) -> Response {
    let Some(fetcher) = &state.runtime_enrichment.source_verification else {
        return unavailable(contract_id);
    };
    let contract_id = match path::contract_id(&contract_id) {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let row = match queries::fetch_wasm_interface(&state.ch(), &contract_id).await {
        Ok(Some(r)) => r,
        Ok(None) => return errors::not_found("contract not found"),
        Err(e) => {
            tracing::error!("DB error resolving wasm_hash for {contract_id}: {e}");
            return errors::internal_error(errors::DB_ERROR, "database error");
        }
    };
    let Some(wasm_hash) = row.wasm_hash else {
        return errors::not_found("contract has no wasm (SAC or pre-upload)");
    };
    let aggregate = match source_verification::fetch_aggregate(fetcher, &wasm_hash).await {
        Ok(agg) => agg,
        Err(e) => {
            tracing::error!(
                "source verification lookup failed for {contract_id} ({wasm_hash}): {e}"
            );
            return errors::internal_error(
                errors::SOURCE_VERIFICATION_FAILED,
                "the source verification service could not be read",
            );
        }
    };
    let (status, shown) = match source_verification::reduce(&aggregate) {
        Ok(reduced) => reduced,
        Err(e) => {
            tracing::error!(
                "source verification answer unusable for {contract_id} ({wasm_hash}): {e}"
            );
            return errors::internal_error(
                errors::SOURCE_VERIFICATION_FAILED,
                "the source verification service gave no usable answer",
            );
        }
    };
    let mut source = None;
    let mut build = None;
    if let Some(mut r) = shown {
        // The recipe comes from the verifier whose archive is offered.
        match archive_of(&aggregate.source_code_verifications) {
            Ok(Some((publisher, published))) => {
                r = publisher.clone();
                source = Some(published);
            }
            Ok(None) => {}
            Err(e) => {
                tracing::error!("verified source archive rejected for {contract_id}: {e}");
                return errors::internal_error(
                    errors::SOURCE_ARCHIVE_INVALID,
                    "the verified source archive failed its checks",
                );
            }
        }
        build = Some(BuildRecipe {
            package: build_option(&r, "package"),
            manifest_path: build_option(&r, "manifest-path"),
            report_url: report_url(&r),
            image: r.bldimg,
            options: r.bldopt,
            arguments: r.bldarg,
            verified_at: r.processed_at,
        });
    }
    let mut resp = Json(SourceVerificationResponse {
        contract_id: row.contract_id,
        wasm_hash: Some(wasm_hash),
        status,
        checked_at: Some(aggregate.updated_at),
        verifiers: aggregate
            .source_code_verifications
            .into_iter()
            .map(|r| SourceVerifier {
                name: r.verifier.name,
                url: r.verifier.url,
                status: r.status,
            })
            .collect(),
        source,
        build,
    })
    .into_response();
    // A new verification can land at any time: the contract-detail tier.
    cache_control::attach(&mut resp, cache_control::MEDIUM);
    resp
}

/// A network without a verifier service says so on every contract page:
/// an explicit status, not a 404 that also means "no such contract", and
/// cached, because it changes only with a deploy. Neither the database nor
/// the service is asked.
fn unavailable(contract_id: String) -> Response {
    let contract_id = match path::contract_id(&contract_id) {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    let mut resp = Json(SourceVerificationResponse {
        contract_id,
        wasm_hash: None,
        status: VerificationStatus::Unavailable,
        checked_at: None,
        verifiers: Vec::new(),
        source: None,
        build: None,
    })
    .into_response();
    cache_control::attach(&mut resp, cache_control::LONG);
    resp
}

#[cfg(test)]
mod tests;
