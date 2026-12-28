#!/usr/bin/env sh
# Sign Windows executables in place, before the build calculates checksums.
set +x
set -eu

fail() {
    printf '%s\n' "$*" >&2
    exit 1
}

mode() {
    case "${REQUIRE_WINDOWS_SIGNING:-0}" in
        0|1) ;;
        *) fail 'Set REQUIRE_WINDOWS_SIGNING to 0 or 1.' ;;
    esac

    azure=0
    pfx=0
    if [ -n "${AZURE_SIGNING_ENDPOINT:-}${AZURE_SIGNING_ACCOUNT:-}${AZURE_SIGNING_PROFILE:-}${AZURE_CLIENT_ID:-}${AZURE_TENANT_ID:-}${AZURE_CLIENT_SECRET:-}" ]; then
        [ -n "${AZURE_SIGNING_ENDPOINT:-}" ] && [ -n "${AZURE_SIGNING_ACCOUNT:-}" ] &&
            [ -n "${AZURE_SIGNING_PROFILE:-}" ] && [ -n "${AZURE_CLIENT_ID:-}" ] &&
            [ -n "${AZURE_TENANT_ID:-}" ] && [ -n "${AZURE_CLIENT_SECRET:-}" ] ||
            fail 'Azure signing configuration is incomplete. See docs/windows-signing.md.'
        azure=1
    fi
    if [ -n "${WINDOWS_SIGN_PFX_BASE64:-}${WINDOWS_SIGN_PASSWORD:-}" ]; then
        [ -n "${WINDOWS_SIGN_PFX_BASE64:-}" ] && [ -n "${WINDOWS_SIGN_PASSWORD:-}" ] ||
            fail 'PFX signing configuration is incomplete. See docs/windows-signing.md.'
        pfx=1
    fi
    if [ "$azure" -eq 1 ]; then
        printf '%s\n' azure
    elif [ "$pfx" -eq 1 ]; then
        printf '%s\n' pfx
    elif [ "${REQUIRE_WINDOWS_SIGNING:-0}" = 1 ]; then
        fail 'Windows signing is required. Configure Azure or PFX signing.'
    else
        printf '%s\n' unsigned
    fi
}

signing_mode=$(mode)
if [ "$#" -eq 1 ] && [ "$1" = --mode ]; then
    printf '%s\n' "$signing_mode"
    exit 0
fi
[ "$#" -gt 0 ] || fail 'Usage: sh sign-windows.sh WINDOWS_EXE [WINDOWS_EXE ...]'

if [ "$signing_mode" = unsigned ]; then
    printf '%s\n' 'Windows signing credentials are absent. The Windows binaries are unsigned.' >&2
    exit 0
fi

umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM

verify_chain() {
    signed=$1
    shift
    osslsigncode verify "$@" -in "$signed" || fail "Signature verification failed for ${signed##*/}."
}

ca_file=${WINDOWS_SIGN_CA_FILE:-}
if [ -n "$ca_file" ]; then
    [ -f "$ca_file" ] && [ -r "$ca_file" ] || fail 'WINDOWS_SIGN_CA_FILE must be a readable PEM file.'
    command -v osslsigncode >/dev/null || fail 'WINDOWS_SIGN_CA_FILE requires osslsigncode.'
fi

if [ "$signing_mode" = azure ]; then
    command -v jsign >/dev/null || fail 'Azure signing requires jsign.'
    endpoint=${AZURE_SIGNING_ENDPOINT#https://}
    endpoint=${endpoint%/}
    case "$endpoint" in
        *[!a-z0-9.]*|.*) fail 'Use the Azure signing HTTPS endpoint.' ;;
        *.codesigning.azure.net) ;;
        *) fail 'Use the Azure signing HTTPS endpoint.' ;;
    esac
    for file do
        cp "$file" "$work/"
    done
    jsign --storetype TRUSTEDSIGNING --keystore "https://$endpoint" \
        --alias "$AZURE_SIGNING_ACCOUNT/$AZURE_SIGNING_PROFILE" \
        --tsaurl http://timestamp.acs.microsoft.com --tsmode RFC3161 --alg SHA-256 "$work/"*.exe \
        >/dev/null 2>&1 || fail "Azure signing failed (jsign exit $?). Check the endpoint, credentials, and certificate profile."
    GOOS= GOARCH= go -C "$(dirname "$0")" run ./cmd/check-pe-sig "$work/"*.exe ||
        fail 'Azure signature verification failed.'
    if [ -n "$ca_file" ]; then
        for file do
            verify_chain "$work/${file##*/}" -CAfile "$ca_file"
        done
    fi
else
    command -v osslsigncode >/dev/null || fail 'PFX signing requires osslsigncode.'
    printf '%s' "$WINDOWS_SIGN_PFX_BASE64" | base64 -d > "$work/signing.pfx" ||
        fail 'WINDOWS_SIGN_PFX_BASE64 is invalid.'
    for file do
        signed="$work/${file##*/}"
        printf '%s\n' "$WINDOWS_SIGN_PASSWORD" | osslsigncode sign -pkcs12 "$work/signing.pfx" \
            -readpass /dev/stdin -h sha256 -ts http://timestamp.digicert.com \
            -in "$file" -out "$signed" >/dev/null 2>&1 ||
            fail "PFX signing failed for ${file##*/}. Check the certificate, password, and timestamp service."
    done
    if [ -z "$ca_file" ] && [ -f /etc/ssl/certs/ca-certificates.crt ]; then
        ca_file=/etc/ssl/certs/ca-certificates.crt
    fi
    for file do
        if [ -n "$ca_file" ]; then
            verify_chain "$work/${file##*/}" -CAfile "$ca_file"
        else
            verify_chain "$work/${file##*/}"
        fi
    done
fi
for file do
    mv "$work/${file##*/}" "$file"
    printf 'Signed %s with %s.\n' "${file##*/}" "$signing_mode"
done
