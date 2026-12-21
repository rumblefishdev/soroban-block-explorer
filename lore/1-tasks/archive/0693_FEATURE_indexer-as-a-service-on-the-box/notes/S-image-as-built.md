---
title: 'The image (PR c): how it is built, the decisions, what is left'
type: synthesis
status: mature
spawned_from: '0693'
tags: [indexer, serve, image, ci]
links:
  - https://github.com/rumblefishdev/soroban-block-explorer/pull/824
history:
  - date: '2026-12-18'
    status: mature
    who: stkrolikiewicz
    note: 'Written with PR c).'
  - date: '2026-12-18'
    status: mature
    who: stkrolikiewicz
    note: 'The first image: its digest; the package is public and stays so.'
---

# The image as built

Since 0695 the same Dockerfile and job also build the enrichment worker's
image: `crates/Dockerfile`, job `box-images`, dispatch input `box_images`.
Below are the names of the time.

## Implementation Notes

- **`crates/indexer/Dockerfile`**: the `serve` binary for linux/amd64.
  `rust:1.97.1-slim-trixie` builds it (`cargo build --release --locked -p
indexer --bin serve`); `debian:trixie-slim` with `ca-certificates` runs it,
  as root, `ENTRYPOINT /usr/local/bin/serve`. The context is the repository
  root; `Dockerfile.dockerignore` beside it lets in only `Cargo.toml`,
  `Cargo.lock` and `crates/`.
- **`deploy-production.yml`**: the scope moved into its own job, `plan`; the
  new job `indexer-image` runs beside `deploy` on `ubuntu-24.04` (x86_64),
  pushes `ghcr.io/rumblefishdev/soroban-block-explorer/indexer:<sha>` (and
  `:<release tag>` on a tag) and writes the digest into the run's summary.
  `infra/scripts/deploy-scope.sh` prints a fourth key, `image`.
- **Local check** (Apple Silicon, amd64 under Rosetta): a cold
  `docker build` took 7 min 13 s (cargo 6 min 25 s), the image is 128 MB.
  Inside it: root, x86_64, glibc 2.41, CA bundle present; the
  `credential-process` script's `sed` and `date -u -d` steps run as on the
  box; `serve` links only glibc, and without its settings it exits with
  `ENV_NAME is not set`.
- **The first image** (2026-12-18): [run 50277781914](https://github.com/rumblefishdev/soroban-block-explorer/actions/runs/50277781914),
  a dispatch on `develop` at `1b2ca775`, deploy job skipped, image job
  5 min 7 s. Tagged with the SHA only:
  `ghcr.io/rumblefishdev/soroban-block-explorer/indexer@sha256:e9acc0b3632216576a1e96be154598a5fb570dcf0735ac3a148813d01e12417c`.
  It pulls without a login. Beyond Debian it holds the CA bundle and `serve`;
  a search for AWS and GitHub tokens and private keys in the binary, and for
  key and credential files by name, found none.
- **Docs**: `docs/deployment.md` (releases: the image column, the dispatch
  for an image alone), `indexing-pipeline-overview.md` §5.2.1,
  `infrastructure-overview.md` §5.1, the wiki snapshot.

## Design Decisions

### From Plan

1. **GHCR.** The plan said a private package, as prices-api's (its 0367,
   step 1b); it is public, see 13.
2. **Built by `deploy-production.yml` on the release tag** (variant A), on an
   x86_64 runner, pushed with `GITHUB_TOKEN` (`packages: write`), tagged with
   the release tag and the SHA, the digest in the summary. The image and the
   Lambda of one tag are one commit, which the cutover and its rollback use.

### Emerged

3. **Only the tags that deploy Compute build it**: the plain tag, `-all`,
   `-Compute`. They ship the indexer Lambda, so the image of a tag is the
   code its Lambda runs. A `-CloudWatch` or `-web` tag ships no indexer, and
   an image named after it would say otherwise. The rule is in
   `deploy-scope.sh` and pinned by its self-check.
4. **`plan` is its own job**, so the image does not wait for the deploy (about
   15 minutes) and does not fail with it. So the summary says that on a
   release the digest matches the Lambda only if the deploy job succeeded
   (review of #824).
5. **A dispatch builds the image only when asked** (`indexer_image`), and
   `stacks: none` deploys nothing. Found while wiring it: the `production`
   environment admits only `master` and `production-*` tags, so a dispatch
   from `develop` cannot run the deploy job at all. The image job binds no
   environment (its one secret is `GITHUB_TOKEN`), and the deploy job is
   skipped when there is nothing to deploy. A dispatch's image is tagged with
   the SHA only, so no branch name becomes a tag that moves. Only `develop`,
   `master` and `production-*` tags may build it (review of #824): an image
   of any other branch would sit in the production package unreviewed.
6. **No build cache.** Every release changes the sources, so a layer cache
   (`type=gha`) hits only the apt layer and cargo builds from cold anyway.
   The job runs beside the deploy. If it becomes the slow path: cargo-chef
   for a dependency layer, plus that cache.
7. **The docker CLI, no third-party actions**, in the one job holding
   `packages: write`. `docker/login-action`, `build-push-action` and
   `metadata-action` would be three more actions to pin and trust; the
   script is ten lines.
8. **Debian trixie for both stages.** The same release in the builder and the
   runtime gives the binary the glibc it was linked against. The mounted
   `aws_signing_helper` is the Amazon Linux 2023 build (stellar-x402's
   playbook, 1.8.6), glibc 2.34; bookworm (2.36) would do too, trixie is the
   current stable. Rust 1.97.1 is the deploy job's pin, so the image and the
   Lambda are built by one compiler. `ca-certificates`: the AWS SDK's rustls
   reads the system roots (`rustls-native-certs`), and so does the helper.
9. **No init process.** `serve` handles SIGTERM itself, which PID 1 gets; the
   SDK waits for the `credential_process` it starts. `docker run --init` is
   the fix if zombies ever show.
10. **The dispatch input reaches the shell through `env`**, in `plan` and in
    the CDK deploy step, and `plan` has `contents: read` only (review of
    #824). Before, `stacks` was pasted into both scripts, so a quote in it
    ended the string and ran the rest: in `plan` with the workflow's
    `id-token: write`, in the deploy job with AWS credentials. The paste was
    older than this task; moving it made it visible.
11. **A run for the image alone has its own concurrency group** (second
    review of #824). GitHub keeps one waiting run per group and cancels it
    when another arrives, so in `deploy-production` an image build could
    cancel a waiting release. The group stays on the workflow, not on the
    deploy job: a group is served in the order its members started waiting,
    so two tags pushed seconds apart could deploy in the order their `plan`
    jobs ended. The image job stops after 30 min, since a release holds the
    group until it ends.
12. **`aws_config` logs at WARN by default** (second review of #824): at INFO
    it prints the access key id of every session it loads. `RUST_LOG`
    overrides the default, so a value for the box (0694) must keep
    `aws_config=warn`.
13. **The package is public** (the user's decision, 2026-12-18). The first
    push made it public, though GitHub's docs say a new package starts
    private; the cause is not established. It stays: the repository is
    public, so anyone can build the same image, and the box needs no GitHub
    token, no login and no machine account. GitHub's docs also say a public
    package cannot be made private again, only deleted and pushed anew. What
    follows: no secret and no setting goes into the image.

## What is not verified

- The job on a release tag: the first run was a dispatch.
- The `credential_process` with the real helper and key inside the container
  (0694).

## Left

- **0694**: pin a digest in the role `ingestion`; no login to GHCR. The first
  image is enough to write and test the role; for the cutover take the image
  of a release tag, so the box runs the Lambda's commit (decision 2).
  The container also needs `AWS_REGION` (the box's `aws-config` names none),
  the box's `/etc/indexer-box` and the helper mounted read-only, a restart
  policy, and a stop grace period of about 130 s (`stop_grace_period`):
  SIGTERM lets `serve` finish the file it is on, which may take up to 120 s
  (`FILE_TIMEOUT`), and Docker's default 10 s would SIGKILL it in between,
  losing that file's enrichment candidates (review of #824).
