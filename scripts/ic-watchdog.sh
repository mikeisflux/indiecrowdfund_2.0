#!/bin/bash
# IndieCrowdfund on-box watchdog. Installed to /usr/local/bin/ic-watchdog.sh
# by scripts/setup-watchdog.sh and run every 30s by ic-watchdog.timer.
#
# Two probes, two ladders:
#
#   LIVE   GET /api/health/live   "is the Node event loop answering?"
#   READY  GET /api/health/ready  "can the app reach Postgres?"
#
# The first watchdog only had LIVE, which answers even when Postgres is gone.
# So the outage we actually keep having -- "the database separates from the
# server", every page 500s, the box looks alive -- was invisible to it and got
# fixed by hand with a reboot. READY closes that hole, and the DB ladder does
# the targeted thing before anything drastic:
#
#   Postgres not accepting connections (pg_isready 2 / unit inactive):
#       2 (60s)  systemctl restart postgresql
#       5        restart postgresql + pm2 reload all
#       8        reboot
#   Postgres rejecting (pg_isready 1: starting up, or too many connections):
#       2        terminate idle backends older than 2 min
#       4        pm2 reload all (drops every app pool)
#       7        restart postgresql
#      10        reboot
#   Postgres fine but the app can't reach it (stale pool, DNS, socket):
#       2        pm2 reload all
#       5        restart postgresql + pm2 reload all
#       8        reboot
#
# LIVE ladder (unchanged): 3 reload / 6 restart pm2 daemon / 9 reboot.
#
# NGINX probe: the app can be perfectly healthy on :3000 while nginx is
# dead, and that is invisible to the other two probes. Dec 5 2026: the daily
# cron restarted nginx, DNS blinked, nginx refused to load because the
# SendGrid link-branding vhost names "sendgrid.net" as an upstream, and the
# site was down 3.5 hours until a hand reboot. Now: if nginx is not active
# or not accepting on :80, restart it at the 1st failure (30s), again at the
# 3rd, and log `nginx -t` so the reason is in incidents.log.
#
# Each tier fires once per failure episode. A cooldown caps actions at
# MAX_ACTIONS per 10 minutes so a real bug cannot churn the box. Boot grace:
# nothing for 2 minutes after boot. Every decision goes to journalctl
# (journalctl -t ic-watchdog) AND to /var/lib/ic-watchdog/incidents.log, so
# "how long was it down and why" has an answer next time.
#
# Optional alert: put ALERT_WEBHOOK_URL=https://discord.com/api/webhooks/...
# in /etc/ic-watchdog.env and every action and recovery posts there.
#
# PM2_HOME must point at the daemon that owns the cluster (systemd runs this
# without HOME; pm2 then invents /etc/.pm2 and reloads an empty list).
set -u

export HOME=/root
export PM2_HOME=/root/.pm2
PM2_BIN=$(command -v pm2 || echo /usr/bin/pm2)

STATE_DIR=/var/lib/ic-watchdog
FAIL_FILE=$STATE_DIR/failures
DB_FAIL_FILE=$STATE_DIR/db_failures
NGINX_FAIL_FILE=$STATE_DIR/nginx_failures
NGINX_URL=http://127.0.0.1/api/health/live
NGINX_HOST=${NGINX_HOST:-indiecrowdfund.com}
ACTIONS_FILE=$STATE_DIR/actions
INCIDENTS=$STATE_DIR/incidents.log
LIVE_URL=http://127.0.0.1:3000/api/health/live
READY_URL=http://127.0.0.1:3000/api/health/ready
PROBE_TIMEOUT=10
BOOT_GRACE=120
COOLDOWN_WINDOW=600
MAX_ACTIONS=4
PG_UNIT=${PG_UNIT:-postgresql}

# LIVE ladder
T_RELOAD=3
T_PM2_RESTART=6
T_REBOOT=9
REBOOT_RETRY_EVERY=10

mkdir -p "$STATE_DIR"
touch "$FAIL_FILE" "$DB_FAIL_FILE" "$NGINX_FAIL_FILE" "$ACTIONS_FILE" "$INCIDENTS"
[ -f /etc/ic-watchdog.env ] && . /etc/ic-watchdog.env
ALERT_WEBHOOK_URL=${ALERT_WEBHOOK_URL:-}

log() { logger -t ic-watchdog -- "$*"; }
incident() {
  # $1 = line. Timestamped, append-only, readable with: tail /var/lib/ic-watchdog/incidents.log
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" >> "$INCIDENTS"
  log "$*"
}
alert() {
  [ -z "$ALERT_WEBHOOK_URL" ] && return 0
  local msg="[icf-watchdog $(hostname)] $*"
  # Discord/Slack-compatible JSON. Fire and forget; never block the watchdog.
  curl -s -m 8 -H 'Content-Type: application/json' \
    -d "{\"content\": $(printf '%s' "$msg" | sed 's/\\/\\\\/g; s/"/\\"/g; s/^/"/; s/$/"/')}" \
    "$ALERT_WEBHOOK_URL" >/dev/null 2>&1 || true
}
read_count() { local v; v=$(cat "$1" 2>/dev/null || echo 0); case "$v" in (*[!0-9]*|"") v=0 ;; esac; echo "$v"; }

# Boot grace -- skip probe entirely
uptime_sec=$(awk '{print int($1)}' /proc/uptime)
if [ "$uptime_sec" -lt "$BOOT_GRACE" ]; then
  exit 0
fi

# Cooldown bookkeeping shared by both ladders. Returns 0 if an action may run.
may_act() {
  local now cutoff recent
  now=$(date +%s)
  cutoff=$((now - COOLDOWN_WINDOW))
  awk -v c="$cutoff" '$1 > c' "$ACTIONS_FILE" > "$ACTIONS_FILE.tmp" && mv "$ACTIONS_FILE.tmp" "$ACTIONS_FILE"
  recent=$(wc -l < "$ACTIONS_FILE")
  if [ "$recent" -ge "$MAX_ACTIONS" ]; then
    log "cooldown active ($recent actions in last $((COOLDOWN_WINDOW / 60))min) -- refusing $1"
    return 1
  fi
  echo "$now" >> "$ACTIONS_FILE"
  return 0
}

do_pm2_reload()   { "$PM2_BIN" reload all 2>&1 | head -20 | logger -t ic-watchdog; }
do_pg_restart()   { systemctl restart "$PG_UNIT" 2>&1 | logger -t ic-watchdog; }
do_pg_idle_kill() {
  # Free pool slots held by idle sessions (a leaked pool, a forgotten psql,
  # the MCP server). Never touches active queries or ourselves.
  sudo -u postgres psql -At -c "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE state = 'idle' AND pid <> pg_backend_pid() AND state_change < now() - interval '2 minutes';" 2>&1 | logger -t ic-watchdog
}

# ---------------------------------------------------------------- LIVE probe
http_code=$(curl -s -o /dev/null -w "%{http_code}" --max-time "$PROBE_TIMEOUT" "$LIVE_URL" 2>/dev/null)
curl_exit=$?

if [ "$curl_exit" -eq 0 ] && [ "$http_code" -ge 200 ] && [ "$http_code" -lt 500 ]; then
  if [ "$http_code" -ne 200 ]; then
    log "live probe returned HTTP $http_code -- app alive but check the deployed build"
  fi
  prev=$(read_count "$FAIL_FILE")
  if [ "$prev" -gt 0 ]; then
    incident "RECOVERED live after $prev consecutive failures"
    alert "Site is answering again after $prev failed liveness probes ($((prev * 30))s)."
  fi
  echo 0 > "$FAIL_FILE"
else
  failures=$(( $(read_count "$FAIL_FILE") + 1 ))
  echo "$failures" > "$FAIL_FILE"
  log "live probe failed (consecutive=$failures curl_exit=$curl_exit http=$http_code)"
  [ "$failures" -eq 1 ] && incident "DOWN live probe failing (curl_exit=$curl_exit http=$http_code)"

  action=""
  if [ "$failures" -eq "$T_RELOAD" ]; then action="reload"
  elif [ "$failures" -eq "$T_PM2_RESTART" ]; then action="pm2_restart"
  elif [ "$failures" -eq "$T_REBOOT" ]; then action="reboot"
  elif [ "$failures" -gt "$T_REBOOT" ] && [ $(( (failures - T_REBOOT) % REBOOT_RETRY_EVERY )) -eq 0 ]; then action="reboot"
  fi
  if [ -n "$action" ] && may_act "$action"; then
    case "$action" in
      reload)      incident "ACTION pm2 reload all (live failures=$failures)"; alert "App not answering for $((failures * 30))s: pm2 reload."; do_pm2_reload ;;
      pm2_restart) incident "ACTION systemctl restart pm2-root (live failures=$failures)"; alert "App still down after reload: restarting pm2 daemon."; systemctl restart pm2-root.service ;;
      reboot)      incident "ACTION reboot (live failures=$failures)"; alert "App still down: REBOOTING the server."; /usr/sbin/reboot ;;
    esac
  fi
  # The app isn't answering at all; the other probes would only add noise.
  exit 0
fi

# --------------------------------------------------------------- NGINX probe
# Any HTTP answer on :80 counts (the vhost may 301 to https); only "nothing
# listening" or an inactive unit is a failure.
nginx_code=$(curl -s -o /dev/null -w "%{http_code}" --max-time "$PROBE_TIMEOUT" -H "Host: $NGINX_HOST" "$NGINX_URL" 2>/dev/null)
nginx_exit=$?
if systemctl is-active --quiet nginx && [ "$nginx_exit" -eq 0 ] && [ "$nginx_code" != "000" ]; then
  prev=$(read_count "$NGINX_FAIL_FILE")
  if [ "$prev" -gt 0 ]; then
    incident "RECOVERED nginx after $prev consecutive failures"
    alert "nginx is serving again after $prev failed probes ($((prev * 30))s)."
  fi
  echo 0 > "$NGINX_FAIL_FILE"
else
  nf=$(( $(read_count "$NGINX_FAIL_FILE") + 1 ))
  echo "$nf" > "$NGINX_FAIL_FILE"
  unit_state=$(systemctl is-active nginx 2>/dev/null || echo unknown)
  log "nginx probe failed (consecutive=$nf curl_exit=$nginx_exit http=$nginx_code unit=$unit_state)"
  if [ "$nf" -eq 1 ]; then
    cfg=$(nginx -t 2>&1 | tail -n 3 | tr '\n' ' ' | head -c 400)
    incident "NGINX-DOWN unit=$unit_state http=$nginx_code nginx -t: $cfg"
  fi
  action=""
  if [ "$nf" -eq 1 ] || [ "$nf" -eq 3 ]; then action="nginx_restart"
  elif [ "$nf" -eq 6 ] || { [ "$nf" -gt 6 ] && [ $(( (nf - 6) % REBOOT_RETRY_EVERY )) -eq 0 ]; }; then action="reboot"
  fi
  if [ -n "$action" ] && may_act "$action"; then
    case "$action" in
      nginx_restart) incident "ACTION systemctl restart nginx (nginx failures=$nf)"; alert "nginx is down (app itself is fine): restarting nginx."; systemctl restart nginx 2>&1 | logger -t ic-watchdog ;;
      reboot)        incident "ACTION reboot (nginx failures=$nf)"; alert "nginx will not come back: REBOOTING the server."; /usr/sbin/reboot ;;
    esac
  fi
  # Fall through: the DB probe below goes straight to :3000 and is still useful.
fi

# --------------------------------------------------------------- READY probe
ready_body=$(curl -s --max-time "$PROBE_TIMEOUT" -w '\n%{http_code}' "$READY_URL" 2>/dev/null)
ready_exit=$?
ready_code=$(printf '%s' "$ready_body" | tail -n1)
ready_json=$(printf '%s' "$ready_body" | sed '$d' | tr -d '\n' | head -c 300)

if [ "$ready_exit" -eq 0 ] && [ "$ready_code" = "404" ]; then
  # Running build predates the probe. Nothing to do until it is deployed.
  exit 0
fi

if [ "$ready_exit" -eq 0 ] && [ "$ready_code" = "200" ]; then
  prev=$(read_count "$DB_FAIL_FILE")
  if [ "$prev" -gt 0 ]; then
    incident "RECOVERED database after $prev consecutive failures"
    alert "Database is reachable again after $prev failed probes ($((prev * 30))s)."
  fi
  echo 0 > "$DB_FAIL_FILE"
  exit 0
fi

dbf=$(( $(read_count "$DB_FAIL_FILE") + 1 ))
echo "$dbf" > "$DB_FAIL_FILE"

# What state is Postgres actually in?
#   pg_isready: 0 accepting, 1 rejecting (starting / too many connections), 2 no response, 3 misconfigured
pg_state=3
if command -v pg_isready >/dev/null 2>&1; then
  pg_isready -h 127.0.0.1 -p "${PGPORT:-5432}" -q; pg_state=$?
elif systemctl is-active --quiet "$PG_UNIT"; then
  pg_state=0
else
  pg_state=2
fi
pg_unit_state=$(systemctl is-active "$PG_UNIT" 2>/dev/null || echo unknown)
log "db probe failed (consecutive=$dbf http=$ready_code pg_isready=$pg_state unit=$pg_unit_state body=$ready_json)"
[ "$dbf" -eq 1 ] && incident "DB-DOWN app cannot reach Postgres (http=$ready_code pg_isready=$pg_state unit=$pg_unit_state) $ready_json"

action=""
case "$pg_state" in
  2|3)
    # Postgres is not there.
    if [ "$dbf" -eq 2 ]; then action="pg_restart"
    elif [ "$dbf" -eq 5 ]; then action="pg_restart_reload"
    elif [ "$dbf" -eq 8 ] || { [ "$dbf" -gt 8 ] && [ $(( (dbf - 8) % REBOOT_RETRY_EVERY )) -eq 0 ]; }; then action="reboot"
    fi
    ;;
  1)
    # Postgres is up but refusing: usually connection exhaustion.
    if [ "$dbf" -eq 2 ]; then action="pg_idle_kill"
    elif [ "$dbf" -eq 4 ]; then action="reload"
    elif [ "$dbf" -eq 7 ]; then action="pg_restart"
    elif [ "$dbf" -eq 10 ] || { [ "$dbf" -gt 10 ] && [ $(( (dbf - 10) % REBOOT_RETRY_EVERY )) -eq 0 ]; }; then action="reboot"
    fi
    ;;
  *)
    # Postgres answers pg_isready but the app says it can't reach it:
    # a dead pool inside the workers. Recycle them first.
    if [ "$dbf" -eq 2 ]; then action="reload"
    elif [ "$dbf" -eq 5 ]; then action="pg_restart_reload"
    elif [ "$dbf" -eq 8 ] || { [ "$dbf" -gt 8 ] && [ $(( (dbf - 8) % REBOOT_RETRY_EVERY )) -eq 0 ]; }; then action="reboot"
    fi
    ;;
esac
[ -z "$action" ] && exit 0
may_act "$action" || exit 0

case "$action" in
  pg_idle_kill)      incident "ACTION terminate idle Postgres backends (db failures=$dbf pg_isready=$pg_state)"; alert "Postgres is refusing connections: clearing idle sessions."; do_pg_idle_kill ;;
  reload)            incident "ACTION pm2 reload all (db failures=$dbf pg_isready=$pg_state)"; alert "App lost its database connection for $((dbf * 30))s: recycling workers."; do_pm2_reload ;;
  pg_restart)        incident "ACTION systemctl restart $PG_UNIT (db failures=$dbf pg_isready=$pg_state)"; alert "Postgres is down: restarting it."; do_pg_restart ;;
  pg_restart_reload) incident "ACTION restart $PG_UNIT + pm2 reload all (db failures=$dbf pg_isready=$pg_state)"; alert "Database still unreachable: restarting Postgres and recycling workers."; do_pg_restart; sleep 5; do_pm2_reload ;;
  reboot)            incident "ACTION reboot (db failures=$dbf pg_isready=$pg_state)"; alert "Database still unreachable after restarts: REBOOTING the server."; /usr/sbin/reboot ;;
esac
exit 0
