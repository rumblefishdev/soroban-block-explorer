//! `token_uri` value safety check, run before any RPC-returned URI is fetched.

use std::net::IpAddr;

use super::errors::NftTokenUriError;

/// URI safety check: only `https://` (RFC1035 host, no IP literal /
/// userinfo) and `ipfs://` (a CID that decodes, see [`cid_decodes`]) pass.
pub(super) fn validate_uri(uri: &str) -> Result<(), NftTokenUriError> {
    let uri = uri.trim();
    let bad = || NftTokenUriError::MalformedUri {
        uri: uri.to_owned(),
    };
    if uri.is_empty() {
        return Err(bad());
    }
    let host = if let Some(rest) = uri.strip_prefix("https://") {
        rest
    } else if let Some(rest) = uri.strip_prefix("ipfs://") {
        if rest.is_empty() {
            return Err(bad());
        }
        // Reject path-traversal segments — a contract returning
        // `ipfs://Qm../../etc/passwd` (or percent-encoded variants)
        // could trick a misbehaving gateway into serving an unrelated
        // file. The gateway is the last line of defence, but rejecting
        // up-front keeps the contract-vs-our-validator boundary clean.
        // Decode `%2e` (any case) → `.` first so mixed encodings like
        // `.%2e`, `%2e.`, `%2e/` collapse to literal-dot segments before
        // the per-segment match.
        let normalized = rest.to_ascii_lowercase().replace("%2e", ".");
        if normalized.split('/').any(|seg| seg == ".." || seg == ".") {
            return Err(bad());
        }
        // A CID that does not decode names content no gateway can serve, so
        // asking one only burns retries; e.g. a contract that glues the token
        // id onto the CID (`ipfs://<cid>15`). Some contracts write the gateway
        // path form `ipfs://ipfs/<cid>`; the CID is then the second segment.
        let content = match rest.strip_prefix("ipfs/") {
            Some(after) => after,
            None => rest,
        };
        let cid = content.split(['/', '?', '#', '%']).next().unwrap_or("");
        if !cid_decodes(cid) {
            return Err(bad());
        }
        return Ok(());
    } else {
        return Err(NftTokenUriError::UnsafeScheme {
            uri: uri.to_owned(),
        });
    };
    let authority = host.split(['/', '?', '#']).next().unwrap_or("");
    if authority.contains('@') {
        return Err(bad()); // userinfo masks the host check
    }
    let host_only = authority.split(':').next().unwrap_or("");
    if host_only.is_empty() {
        return Err(bad());
    }
    if !host_only
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
    {
        return Err(bad());
    }
    if host_only.parse::<IpAddr>().is_ok() {
        return Err(bad());
    }
    if !host_only.contains('.') {
        return Err(bad()); // reject `localhost` etc. — must be public DNS
    }
    Ok(())
}

/// Whether `cid` can name content: it decodes as a CID in any multibase
/// encoding (`Qm…` CIDv0, `b…` base32, `z…` base58, …).
pub(super) fn cid_decodes(cid: &str) -> bool {
    cid::Cid::try_from(cid).is_ok()
}

#[cfg(test)]
mod tests;
