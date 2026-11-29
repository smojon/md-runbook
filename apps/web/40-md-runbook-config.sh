#!/bin/sh
# The web app's runtime configuration, written when the container starts (nginx's entrypoint runs
# /docker-entrypoint.d/*.sh before nginx): /config.json, which the app reads on load
# (apps/mobile/src/settings/runtimeConfig.ts), and the team library's location when it is not
# /runbooks/. Both go to /tmp: the container runs read-only (--read-only --tmpfs /tmp).
#
#   MD_RUNBOOK_PUBLIC_URL  the address users reach the web app at (https://runbooks.example.net):
#                          share links, QR codes and pairing links start with it. Default: none,
#                          the app uses the address its page was opened from.
#   MD_RUNBOOK_LIBRARY     the team library's folder on the app's origin, /runbooks/ by default
#                          (/sop/: the folder mounted at /usr/share/nginx/html/sop).
#   MD_RUNBOOK_CONNECT_SRC the only origins, besides the app's own, that the page's script may
#                          connect to (wss://relay.example.net https://*.example.net). Default:
#                          none, any https or wss address. Written to connect-src.vars, which
#                          nginx.conf puts in the Content-Security-Policy header.
#
# No secrets: anyone who reaches the web app can read /config.json. A value that isn't valid
# stops the container, rather than serving links that lead nowhere.
set -eu

out=/tmp/md-runbook
public="${MD_RUNBOOK_PUBLIC_URL:-}"
library="${MD_RUNBOOK_LIBRARY:-/runbooks/}"

fail() {
    echo "$0: $*" >&2
    exit 1
}

public="${public%/}"
if [ -n "$public" ]; then
    case "$public" in
        https://?*) ;;
        http://localhost | http://localhost:* | http://127.0.0.1 | http://127.0.0.1:*) ;;
        *) fail "MD_RUNBOOK_PUBLIC_URL must be an https:// address (http:// only for localhost or 127.0.0.1): $public" ;;
    esac
    # An address only: no query, fragment, user name, quotes or blanks (it goes into JSON as it is).
    if printf '%s' "$public" | grep -q '[^]A-Za-z0-9._~:/%[-]'; then
        fail "MD_RUNBOOK_PUBLIC_URL may contain letters, digits and . _ ~ : / % - [ ] only: $public"
    fi
fi

case "$library" in
    */) ;;
    *) library="$library/" ;;
esac
# A folder path on the app's origin: /runbooks/, /sop/, /teams/ops/; no .., no hidden folders.
if ! printf '%s' "$library" | grep -Eq '^/([A-Za-z0-9_~-][A-Za-z0-9._~-]*/)+$'; then
    fail "MD_RUNBOOK_LIBRARY must be a folder path such as /runbooks/ or /sop/: $library"
fi
# Not over the app's own pages and bundles.
case "$library" in
    /_expo/* | /runbook/* | /hosts/* | /assets/*) fail "MD_RUNBOOK_LIBRARY can't be one of the web app's own paths: $library" ;;
esac

# The Content-Security-Policy's connect-src (nginx.conf). Unset: the policy of the meta tag in
# apps/mobile/public/index.html, https and wss anywhere (the relay, the library and the assistant
# are addresses users set in the app). Set: the app's own origin plus the listed origins only, so
# script injected into the page can't send the stored tokens anywhere else. No localhost entries.
broad="'self' https: wss: ws://localhost:* ws://127.0.0.1:* http://localhost:* http://127.0.0.1:*"
connect_src="$broad"
nl='
'
# A host as CSP writes it: DNS labels, or *. and at least two labels (*.example.net, not *.net).
label='[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?'
origin_re='^(https|wss)://(\*\.'"$label"'(\.'"$label"')+|'"$label"'(\.'"$label"')*)(:[0-9]{1,5})?$'
listed="${MD_RUNBOOK_CONNECT_SRC:-}"
# Space-separated origins: no quotes but in 'self', no ; or , (another directive or source), no
# tabs or new lines, nothing nginx would read in its quoted string ($, \, ").
case "$listed" in
    *"$nl"*) fail "MD_RUNBOOK_CONNECT_SRC must be one line of space-separated origins" ;;
esac
if printf '%s' "$listed" | grep -q "[^A-Za-z0-9.:/*' -]"; then
    fail "MD_RUNBOOK_CONNECT_SRC may contain letters, digits, spaces and . : / * - only: $listed"
fi
origins=""
set -f # a * in an origin is not a file name pattern
for item in $listed; do
    item="${item%/}"
    # The app's own origin is always allowed: 'self' alone means nothing else.
    [ "$item" = "'self'" ] && continue
    if ! printf '%s' "$item" | grep -Eq "$origin_re"; then
        fail "MD_RUNBOOK_CONNECT_SRC: each item must be an https:// or wss:// origin, such as wss://relay.example.net or https://*.example.net (no path, no other scheme): $item"
    fi
    case "${item#*://}" in
        *:*)
            port="${item##*:}"
            if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
                fail "MD_RUNBOOK_CONNECT_SRC: the port must be 1 to 65535: $item"
            fi
            ;;
    esac
    origins="$origins $item"
done
set +f
if [ -n "$(printf '%s' "$listed" | tr -d ' ')" ]; then
    connect_src="'self'"
    # CSP Level 3 lets 'self' match wss:// on the page's host and port, and a wss:// source
    # match https:// too (https://www.w3.org/TR/CSP3/#match-url-to-source-expression and
    # #match-schemes). Older Safari didn't match wss:// with 'self' (WebKit bug 201591, fixed
    # with bug 235873 in April 2022). For it, the relay on the app's own address (/v1/) is
    # named too: the public address's host, as wss://.
    case "$public" in
        https://*)
            own="${public#https://}"
            own="wss://${own%%/*}"
            if printf '%s' "$own" | grep -Eq "$origin_re"; then
                connect_src="$connect_src $own"
            fi
            ;;
    esac
    connect_src="$connect_src$origins"
fi

mkdir -p "$out"
if [ -n "$public" ]; then
    printf '{"publicUrl":"%s","library":"%s"}\n' "$public" "$library" > "$out/config.json"
else
    printf '{"library":"%s"}\n' "$library" > "$out/config.json"
fi

# The library at another path: served from the folder of that name under the web root, with the
# same rules as /runbooks/ (nginx.conf includes /tmp/md-runbook/*.conf).
rm -f "$out/library.conf"
if [ "$library" != /runbooks/ ]; then
    printf 'location %s {\n    include /etc/nginx/md-runbook-library.conf;\n}\n' "$library" > "$out/library.conf"
fi

# Always written: nginx.conf includes it by name, so nginx won't start without it.
printf 'set $md_runbook_connect_src "%s";\n' "$connect_src" > "$out/connect-src.vars"

echo "$0: config.json: $(cat "$out/config.json")"
echo "$0: connect-src $connect_src"
