use super::*;

#[test]
fn format_comes_from_the_extension() {
    let base = "https://results.example/sources/ab";
    assert_eq!(format_of(&format!("{base}.tar.gz")).unwrap(), "tar.gz");
    assert_eq!(format_of(&format!("{base}.tgz")).unwrap(), "tar.gz");
    assert_eq!(format_of(&format!("{base}.zip")).unwrap(), "zip");
    assert!(matches!(
        format_of(&format!("{base}.rar")),
        Err(ArchiveError::UnknownFormat(_))
    ));
}

#[test]
fn archive_must_be_https_on_the_verifier_host() {
    let verifier = "https://results.staging.example";
    check_host("https://results.staging.example/sources/a.zip", verifier).unwrap();
    check_host(
        "https://results.staging.example:443/sources/a.zip",
        verifier,
    )
    .unwrap();
    for bad in [
        "https://results.staging.example:8443/sources/a.zip",
        "http://results.staging.example/sources/a.zip",
        "https://evil.example/sources/a.zip",
        "https://results.staging.example.evil.example/a.zip",
        "file:///etc/passwd",
        "not a url",
        "https://10.0.0.1/sources/a.zip",
    ] {
        assert!(
            matches!(check_host(bad, verifier), Err(ArchiveError::ForeignUrl(_))),
            "{bad} must be refused"
        );
    }
}

#[test]
fn an_ip_literal_is_refused_even_as_the_verifier_host() {
    for (archive, verifier) in [
        ("https://10.0.0.1/a.zip", "https://10.0.0.1"),
        ("https://[::1]/a.zip", "https://[::1]"),
    ] {
        assert!(
            matches!(
                check_host(archive, verifier),
                Err(ArchiveError::ForeignUrl(_))
            ),
            "{archive}"
        );
    }
}

#[test]
fn pick_takes_the_first_usable_mirror() {
    let verifier = "https://results.staging.example";
    let links = |urls: &[&str]| -> Vec<Link> {
        urls.iter()
            .map(|u| Link {
                url: u.to_string(),
                kind: None,
            })
            .collect()
    };
    let mirrors = links(&[
        "https://mirror.example/a.zip",
        "https://results.staging.example/a.tar.zst",
        "https://results.staging.example/a.tar.gz",
        "https://results.staging.example/b.zip",
    ]);
    assert_eq!(
        pick(&mirrors, verifier).unwrap(),
        Some((
            "https://results.staging.example/a.tar.gz".to_string(),
            "tar.gz"
        ))
    );
    assert_eq!(pick(&[], verifier).unwrap(), None);
    assert!(pick(&links(&["https://mirror.example/a.zip"]), verifier).is_err());
}
