# syntax=docker/dockerfile:1@sha256:ecfaec9ed6d810b56388c508f4121597bfbba70d41a6dfeee4d8cad5f295fc32
ARG MICA_BUILD_BASE
# On the builder's own platform, as common/board: the package is architecture data (MICA_DEB_ARCH), packed by Bun,
# and mica-build-env has no armhf image.
FROM --platform=$BUILDPLATFORM ${MICA_BUILD_BASE} AS pack
COPY --from=tooling src/ /tooling/src/
COPY init/ /in/init/
COPY --from=common copyright /in/copyright
COPY control/mica-ssd202d-bluetooth.control /in/control
ARG MICA_DEB_ARCH
ARG SOURCE_DATE_EPOCH
# Provenance, written into the control file by mica-build-tools' deb pack (its design 3.3.2).
ARG MICA_DEB_SOURCE_REPO
RUN set -eu; \
    for s in mica-ssd202d-radio-reset mica-cpcd mica-cpc-hci-bridge; do \
        install -D -m 0755 "/in/init/$s" "/stage/etc/init.d/$s"; \
    done; \
    install -D -m 0644 /in/init/radio.sh /stage/usr/lib/mica/ssd202d/radio.sh; \
    install -D -m 0644 /in/init/cpcd.conf /stage/etc/mica/cpcd.conf; \
    install -D -m 0644 /in/init/bt.conf /stage/usr/lib/mica/ssd202d/bt.conf; \
    ln -s /run/mica/cpc-hci/bt.conf /stage/etc/mica/bt.conf; \
    install -d /stage/etc/runlevels/default; \
    for s in mica-ssd202d-radio-reset mica-cpcd mica-cpc-hci-bridge mica-bt; do \
        ln -s "/etc/init.d/$s" "/stage/etc/runlevels/default/$s"; \
    done; \
    install -D -m 0644 /in/copyright /stage/usr/share/doc/mica-ssd202d-bluetooth/copyright; \
    bun /tooling/src/cli.ts deb pack --root /stage --control /in/control --arch "$MICA_DEB_ARCH" --out /out
FROM scratch AS out
COPY --from=pack /out/ /
