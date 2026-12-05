# syntax=docker/dockerfile:1@sha256:ecfaec9ed6d810b56388c508f4121597bfbba70d41a6dfeee4d8cad5f295fc32
ARG MICA_BUILD_BASE
# On the builder's own platform, as common/board: the package is architecture data (MICA_DEB_ARCH), packed by Bun,
# and mica-build-env has no armhf image.
FROM --platform=$BUILDPLATFORM ${MICA_BUILD_BASE} AS pack
COPY --from=tooling src/ /tooling/src/
COPY --from=common copyright /in/copyright
COPY control/mica-ssd202d-bluetooth.control /in/control
ARG MICA_DEB_ARCH
ARG SOURCE_DATE_EPOCH
# Provenance, written into the control file by mica-build-tools' deb pack (its design 3.3.2).
ARG MICA_DEB_SOURCE_REPO
RUN set -eu; \
    install -d /stage/etc/runlevels/default; \
    ln -s /etc/init.d/mica-bt /stage/etc/runlevels/default/mica-bt; \
    install -D -m 0644 /in/copyright /stage/usr/share/doc/mica-ssd202d-bluetooth/copyright; \
    bun /tooling/src/cli.ts deb pack --root /stage --control /in/control --arch "$MICA_DEB_ARCH" --out /out
FROM scratch AS out
COPY --from=pack /out/ /
