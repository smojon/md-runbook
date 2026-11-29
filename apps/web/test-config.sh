#!/bin/sh
# Tests for 40-md-runbook-config.sh, without a container: sh apps/web/test-config.sh [SCRIPT]
# (SCRIPT: the one next to this file by default). The Web image workflow runs it with the
# runner's sh, and in the image (busybox) on the image's own copy.
set -eu

here="$(cd "$(dirname "$0")" && pwd)"
script="${1:-$here/40-md-runbook-config.sh}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# The script writes to /tmp/md-runbook: this copy writes to $work/out instead.
sed "s|^out=/tmp/md-runbook\$|out=$work/out|" "$script" > "$work/config.sh"
grep -q "^out=$work/out\$" "$work/config.sh"

broad="'self' https: wss: ws://localhost:* ws://127.0.0.1:* http://localhost:* http://127.0.0.1:*"
failed=0
nl='
'
tab="$(printf '\t')"

# run NAME=VALUE...: the script with these settings only; its status in $code.
run() {
    rm -rf "$work/out"
    set +e
    env -i PATH="$PATH" "$@" sh "$work/config.sh" > "$work/log" 2>&1
    code=$?
    set -e
}

# expect CONNECT_SRC NAME=VALUE...: started, and connect-src.vars sets exactly CONNECT_SRC.
expect() {
    want="set \$md_runbook_connect_src \"$1\";"
    shift
    run "$@"
    got=""
    if [ "$code" = 0 ] && [ -f "$work/out/connect-src.vars" ]; then got="$(cat "$work/out/connect-src.vars")"; fi
    if [ "$code" = 0 ] && [ "$got" = "$want" ] && [ -f "$work/out/config.json" ]; then
        echo "ok: $*"
    else
        echo "FAIL: $* (status $code)"
        echo "  want: $want"
        echo "  got:  $got"
        sed 's/^/  log: /' "$work/log"
        failed=1
    fi
}

# refused NAME=VALUE...: stopped with a message, and nothing written for nginx.
refused() {
    run "$@"
    if [ "$code" != 0 ] && [ ! -e "$work/out/connect-src.vars" ] && grep -q 'MD_RUNBOOK_' "$work/log"; then
        echo "ok: refused $*"
    else
        echo "FAIL: not refused: $* (status $code)"
        sed 's/^/  log: /' "$work/log"
        failed=1
    fi
}

C=MD_RUNBOOK_CONNECT_SRC
P=MD_RUNBOOK_PUBLIC_URL

# Unset, empty or blank: today's broad policy, the meta tag's.
expect "$broad"
expect "$broad" "$C="
expect "$broad" "$C=   "
expect "$broad" "$P=https://runbooks.example.net"

# Set: 'self' and the listed origins only.
expect "'self' wss://relay.example.net" "$C=wss://relay.example.net"
expect "'self' wss://relay.example.net https://*.example.net https://api.anthropic.com" \
    "$C=wss://relay.example.net https://*.example.net https://api.anthropic.com"
expect "'self' https://library.example.net:8443 wss://relay" "$C=  https://library.example.net:8443/   wss://relay  "
expect "'self' https://Raw.GitHubUserContent.com https://10.0.0.5:65535" "$C=https://Raw.GitHubUserContent.com https://10.0.0.5:65535"
expect "'self'" "$C='self'"
expect "'self' https://a.example.net" "$C='self' https://a.example.net"
# The relay on the app's own address, by name for older Safari: from the public address.
expect "'self' wss://runbooks.example.net wss://relay.example.net" "$P=https://runbooks.example.net/" "$C=wss://relay.example.net"
expect "'self' wss://runbooks.example.net:8443" "$P=https://runbooks.example.net:8443" "$C='self'"
expect "'self' https://a.example.net" "$P=http://localhost:8080" "$C=https://a.example.net"

# Not an https:// or wss:// origin.
for bad in http://relay.example.net ws://relay.example.net ws://localhost:8022 http://127.0.0.1:8080 \
    HTTPS://relay.example.net data: blob: https: wss:// https:// relay.example.net \
    https://relay.example.net/v1 https://relay.example.net/v1/ https://relay.example.net//; do
    refused "$C=$bad"
done
# Query, fragment, user name, IPv6, bad labels, bad ports.
for bad in 'https://relay.example.net?x=1' 'https://relay.example.net#x' 'https://user@relay.example.net' \
    'https://[::1]:8022' 'https://-bad.example.net' 'https://bad-.example.net' 'https://relay..example.net' \
    'https://.example.net' 'https://relay.example.net.' 'https://relay.example.net:0' \
    'https://relay.example.net:65536' 'https://relay.example.net:123456' 'https://relay.example.net:' \
    'https://relay.example.net:abc' 'https://relay.example.net:*' 'https://relay_1.example.net'; do
    refused "$C=$bad"
done
# Wildcards: only *. in front of at least two labels.
for bad in '*' 'https://*' 'wss://*' 'https://*.net' 'https://*example.net' 'https://a.*.example.net' \
    'https://**.example.net' 'https://*.*.example.net' '*.example.net' 'https:*'; do
    refused "$C=$bad"
done
# Keywords and anything that could add a directive, a source or nginx syntax.
for bad in "'none'" "'unsafe-inline'" "'unsafe-eval'" "self" "'self" "https://a.example.net; script-src *" \
    'https://a.example.net;' 'https://a.example.net,https://b.example.net' 'https://a.example.net, https://b.example.net' \
    'https://a.example.net"' 'https://a.example.net" always; add_header X y' 'https://a.example.net$host' \
    'https://a.example.net\' 'https://a.example.net{' 'https://a.example.net}' "https://a.example.net${nl}https://b.example.net" \
    "https://a.example.net${tab}https://b.example.net" "https://a.example.net${nl}" "$(printf 'https://a.example.net\r')"; do
    refused "$C=$bad"
done
# A valid list with one bad item: refused as a whole.
refused "$C=wss://relay.example.net http://library.example.net"
# The other settings' checks still stop the script first.
refused "$P=http://runbooks.example.net" "$C=wss://relay.example.net"

if [ "$failed" != 0 ]; then
    echo "test-config.sh: FAILED"
    exit 1
fi
echo "test-config.sh: all passed"
