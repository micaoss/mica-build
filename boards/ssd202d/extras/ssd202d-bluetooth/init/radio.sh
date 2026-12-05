# The user's radio bundle, shared by mica-cpcd and mica-cpc-hci-bridge (sourced, not run). The CPC chain is the
# user's own and none of it ships here: cpcd, libcpc and cpc-hci-bridge are under Silicon Labs' licence, so they come
# from the bundle at RADIO_DIR, a directory on DATA:
#   RADIO_DIR/bin/cpcd, RADIO_DIR/bin/cpc-hci-bridge   executables
#   RADIO_DIR/lib/                                       their libraries (libcpc.so.*)
#   RADIO_DIR/lib/ld-musl-armhf.so.1                     optional: musl's loader, for a bundle built against musl;
#                                                        the binaries then run through it, as this root's libc is glibc
RADIO_DIR=/srv/radio

# radio_has <name>: the bundle has bin/<name>, executable.
radio_has() {
    [ -x "$RADIO_DIR/bin/$1" ]
}

# radio_cmd <name>: sets radio_exec, the program to start, and radio_pre, the arguments before bin/<name>'s own; the
# paths are fixed and hold no spaces.
radio_cmd() {
    if [ -x "$RADIO_DIR/lib/ld-musl-armhf.so.1" ]; then
        radio_exec="$RADIO_DIR/lib/ld-musl-armhf.so.1"
        radio_pre="--library-path $RADIO_DIR/lib $RADIO_DIR/bin/$1"
    else
        radio_exec="$RADIO_DIR/bin/$1"
        radio_pre=""
    fi
}
