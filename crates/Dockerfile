# The services on the box, one image each: the `serve` binary of the crate in
# `CRATE`, for linux/amd64. `indexer` (task 0693) and `enrichment-worker`
# (0695). `deploy-production.yml` (job `box-images`) builds both and pushes
# them to GHCR; a container on the box pins its image by digest (0694).
#
# From the repository root:
#   docker build --platform linux/amd64 --build-arg CRATE=indexer -f crates/Dockerfile .

# The builder's Debian release is the runtime's, so the binary's glibc is.
FROM rust:1.97.1-slim-trixie AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates crates
ARG CRATE
RUN cargo build --release --locked -p "${CRATE:?}" --bin serve

# Debian, not distroless or alpine: the SDK's `credential_process` runs the
# box role's script in here (0692, role `ingestion`), which needs /bin/sh, sed,
# GNU date, and glibc for the `aws_signing_helper` the box mounts (built for
# Amazon Linux 2023, glibc 2.34). Root, because the key it reads is root's,
# 0600. ca-certificates: the AWS SDK and the helper trust the system roots.
FROM debian:trixie-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/serve /usr/local/bin/serve
ENTRYPOINT ["/usr/local/bin/serve"]
