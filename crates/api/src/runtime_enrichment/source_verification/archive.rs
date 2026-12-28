//! Choose the published source archive the page may download (task 0639).
//!
//! Verifiers publish the submitted source as one content-addressed archive
//! (`<sha256>.tar.gz`, as a rule) on their own storage. Its address
//! comes from a third-party document, so it is offered to the browser only
//! when it is https on the verifier's own host. The browser downloads it,
//! checks its sha256 and unpacks it (task 0688).

use super::Link;

#[derive(Debug, thiserror::Error)]
pub enum ArchiveError {
    #[error("archive URL is not https on the verifier's host: {0}")]
    ForeignUrl(String),
    #[error("archive published without its sha256: {0}")]
    MissingSha256(String),
}

/// The archive must sit on the verifier's own host and port, over https, named by a
/// domain — the URL comes from a third-party document, and the browser must
/// not fetch whatever it names. An IP literal is refused, as SEP-1 hosts are.
pub fn check_host(archive_url: &str, verifier_url: &str) -> Result<(), ArchiveError> {
    let (Ok(archive), Ok(verifier)) = (
        reqwest::Url::parse(archive_url),
        reqwest::Url::parse(verifier_url),
    ) else {
        return Err(ArchiveError::ForeignUrl(archive_url.to_owned()));
    };
    // `domain()` is `None` for an IP literal.
    let named = archive.domain().is_some();
    if archive.scheme() != "https"
        || !named
        || archive.host_str() != verifier.host_str()
        || archive.port_or_known_default() != verifier.port_or_known_default()
    {
        return Err(ArchiveError::ForeignUrl(archive_url.to_owned()));
    }
    Ok(())
}

/// The URL of the first published archive the page may download: one on the
/// verifier's own host. A record can list mirrors; one we cannot use does
/// not hide the next. `Ok(None)` when nothing is published at all; the last
/// refusal when nothing usable is.
pub fn pick(links: &[Link], verifier_url: &str) -> Result<Option<String>, ArchiveError> {
    let mut last_err = None;
    for link in links {
        if let Err(e) = check_host(&link.url, verifier_url) {
            last_err = Some(e);
            continue;
        }
        return Ok(Some(link.url.clone()));
    }
    match last_err {
        Some(e) => Err(e),
        None => Ok(None),
    }
}

#[cfg(test)]
mod tests;
