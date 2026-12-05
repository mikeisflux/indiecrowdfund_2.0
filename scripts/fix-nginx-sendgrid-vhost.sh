#!/bin/bash
# Stop nginx's startup from depending on DNS.
#
# Dec 5 2026: the daily nginx restart ran while DNS blinked. The SendGrid
# link-branding vhost (url4414.indiecrowdfund.com) says
# `proxy_pass https://sendgrid.net;`, which nginx resolves ONCE at config
# load; "host not found in upstream" made the whole config invalid, nginx
# would not start, and the site was down 3.5 hours.
#
# Fix: resolve at request time instead. A `resolver` directive plus a
# variable in proxy_pass makes nginx look the name up lazily (and re-check
# it every 5 minutes), so a DNS hiccup at startup costs nothing and a
# hiccup at runtime affects only the SendGrid click-tracking links.
#
# Idempotent. Backs the vhost up, edits it, runs `nginx -t`, reloads on
# success and restores the backup on failure. Run as root.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root: sudo bash $0"; exit 1
fi

BACKUP_DIR=/root/nginx-backups
mkdir -p "$BACKUP_DIR"

# A previous run of this script kept its backups INSIDE sites-enabled, which
# nginx includes wholesale ("conflicting server name ... ignored"). Move any
# such strays out of the way first.
for stray in /etc/nginx/sites-enabled/*.before-dns-fix.* /etc/nginx/conf.d/*.before-dns-fix.*; do
  [ -e "$stray" ] || continue
  mv "$stray" "$BACKUP_DIR/$(basename "$stray")"
  echo "moved stray backup out of nginx's include path: $stray"
done

# Which nameservers may nginx use at request time? nginx wants IPv6
# addresses in brackets, and the systemd-resolved stub (127.0.0.53) is the
# best choice when it is running because it caches and follows the host's
# real DNS settings.
pick_resolver() {
  if systemctl is-active --quiet systemd-resolved 2>/dev/null && grep -q '^nameserver 127.0.0.53' /etc/resolv.conf 2>/dev/null; then
    echo "127.0.0.53"; return
  fi
  local out="" ns
  while read -r ns; do
    case "$ns" in
      *:*) out="$out [$ns]" ;;   # IPv6
      *)   out="$out $ns" ;;
    esac
  done < <(awk '/^nameserver/{print $2}' /etc/resolv.conf /run/systemd/resolve/resolv.conf 2>/dev/null | awk '!seen[$0]++' | head -3)
  out=$(printf '%s' "$out" | sed 's/^ //')
  echo "${out:-1.1.1.1 8.8.8.8}"
}
RESOLVER=$(pick_resolver)
echo "resolver: $RESOLVER"

CHANGED=0
EDITED=()
for link in $(grep -lE 'proxy_pass\s+https?://[a-zA-Z0-9.-]*sendgrid\.net' /etc/nginx/sites-enabled/* /etc/nginx/conf.d/* 2>/dev/null || true); do
  f=$(readlink -f "$link")           # sites-enabled entries are usually symlinks into sites-available
  if grep -q 'set \$sendgrid_upstream' "$f"; then
    echo "already fixed: $f"; continue
  fi
  bak="$BACKUP_DIR/$(basename "$f").before-dns-fix.$(date +%Y%m%d%H%M%S)"
  cp "$f" "$bak"
  EDITED+=("$f|$bak")
  # 1. resolver inside the first server {} block that lacks one.
  if ! grep -q '^\s*resolver ' "$f"; then
    sed -i "0,/server_name/s|^\(\s*\)server_name|\1resolver $RESOLVER valid=300s;\n\1server_name|" "$f"
  fi
  # 2. proxy_pass through a variable, keeping the request URI.
  sed -i -E 's|^(\s*)proxy_pass\s+(https?://[a-zA-Z0-9.-]*sendgrid\.net)[^;]*;|\1set $sendgrid_upstream \2;\n\1proxy_pass $sendgrid_upstream$request_uri;|' "$f"
  echo "patched: $f (backup: $bak)"
  CHANGED=1
done

if [ "$CHANGED" -eq 0 ]; then
  echo "No vhost needed changes."
  nginx -t
else
  if nginx -t; then
    systemctl reload nginx
    echo "nginx reloaded with DNS-independent SendGrid vhost."
  else
    echo "nginx -t FAILED - restoring backups"
    for pair in "${EDITED[@]}"; do
      cp "${pair#*|}" "${pair%%|*}"
    done
    nginx -t
    exit 1
  fi
fi

# 3. Whatever restarts nginx daily should RELOAD instead: a reload keeps the
#    old config serving if the new one fails to load. Show the suspects.
echo
echo "Daily nginx restart suspects (change 'restart nginx' to 'nginx -t && systemctl reload nginx'):"
grep -rlsE 'nginx' /etc/cron.daily /etc/cron.d /etc/cron.hourly /etc/logrotate.d /etc/letsencrypt/renewal-hooks /var/spool/cron/crontabs 2>/dev/null | while read -r s; do
  echo "  $s"
  grep -nE 'restart|reload|nginx' "$s" | head -5 | sed 's/^/      /'
done
