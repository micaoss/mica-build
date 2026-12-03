# syntax=docker/dockerfile:1@sha256:ecfaec9ed6d810b56388c508f4121597bfbba70d41a6dfeee4d8cad5f295fc32
# The toolchain image (bin/toolchain-image.sh): the pinned bun, the pinned docker client and buildx, python3 and
# libcap (build acceptance needs real file capabilities and the RockUSB test transport), and node_modules from the
# tree's frozen bun.lock. No engine source: the engine runs from a host-visible checkout.
#
# Pinned: both bases by digest (bin/mica-tools from resolves them from locks/mica-build-env.lock); the Debian
# packages from the base's own snapshot sources (/etc/apt/sources.list.d/mica-snapshot.sources), their versions
# recorded in /etc/mica-build/build-tools.tsv; node_modules by `bun install --frozen-lockfile`. With
# SOURCE_DATE_EPOCH and the logs and caches that record the build time removed, one set of inputs builds one image.
ARG MICA_DOCKER_CLI_IMAGE
ARG MICA_BUN_IMAGE
FROM ${MICA_DOCKER_CLI_IMAGE} AS cli
FROM ${MICA_BUN_IMAGE}
ARG SOURCE_DATE_EPOCH
COPY --from=cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=cli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
RUN apt-get update && apt-get install -y --no-install-recommends python3 libcap2-bin && \
    mkdir -p /etc/mica-build && \
    dpkg-query -W python3 libcap2-bin libcap2 > /etc/mica-build/build-tools.tsv && \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/*.bin /var/log/apt /var/log/dpkg.log /var/log/alternatives.log \
        /var/cache/ldconfig/aux-cache && \
    command -v getcap && command -v setcap && python3 --version && \
    docker --version && docker buildx version && bun --version
COPY --from=deps package.json bun.lock /opt/mica-toolchain/
RUN cd /opt/mica-toolchain && bun install --frozen-lockfile && \
    sha256sum bun.lock | cut -d' ' -f1 > bun.lock.sha256 && \
    rm -rf /root/.bun/install/cache /root/.cache /tmp/*
