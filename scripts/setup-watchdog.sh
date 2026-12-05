#!/bin/bash
# Installs the on-box watchdog that heals the cluster AND the database path.
# Pairs with scripts/ic-watchdog.sh.
#
# What this gives you:
#   - 30s probes of /api/health/live (event loop) and /api/health/ready
#     (can the app reach Postgres). ~60-90s detection latency.
#   - Targeted recovery: restart Postgres if it died, clear idle sessions if
#     it is refusing connections, recycle the app's pool if it went stale.
#     Reboot only as the last rung. Cooldown caps actions at 4 per 10min.
#   - Postgres restarts itself if it crashes, and the kernel's OOM killer is
#     told to take a Node worker before it takes Postgres.
#   - Every decision in journalctl (`journalctl -t ic-watchdog -f`) and in
#     /var/lib/ic-watchdog/incidents.log, so "how long was it down" has an
#     answer.
#   - Optional Discord/Slack alert: ALERT_WEBHOOK_URL in /etc/ic-watchdog.env.
#
# Run as root on the production box. Safe to re-run -- it idempotently
# overwrites the script, the units and the drop-ins.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root: sudo bash $0"
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SRC_WATCHDOG="$SCRIPT_DIR/ic-watchdog.sh"

if [ ! -f "$SRC_WATCHDOG" ]; then
  echo "ERROR: $SRC_WATCHDOG missing. Run from the repo with scripts/ on disk."
  exit 1
fi

echo "[1/6] Installing watchdog script to /usr/local/bin/..."
install -m 0755 "$SRC_WATCHDOG" /usr/local/bin/ic-watchdog.sh
mkdir -p /var/lib/ic-watchdog
touch /var/lib/ic-watchdog/incidents.log

if [ ! -f /etc/ic-watchdog.env ]; then
  cat > /etc/ic-watchdog.env <<'ENV'
# Optional. A Discord or Slack incoming-webhook URL; the watchdog posts every
# action and recovery here. Leave empty for journal + incidents.log only.
ALERT_WEBHOOK_URL=
ENV
  chmod 600 /etc/ic-watchdog.env
fi

# The first watchdog release ran pm2 without HOME/PM2_HOME set, so pm2
# spawned a stray daemon at /etc/.pm2 (and "reloaded" its empty process
# list instead of the real cluster). Kill and remove it if present.
if [ -d /etc/.pm2 ]; then
  echo "    Cleaning up stray PM2 daemon at /etc/.pm2 (from pre-fix watchdog)..."
  PM2_HOME=/etc/.pm2 pm2 kill >/dev/null 2>&1 || true
  rm -rf /etc/.pm2
fi

# Postgres: come back on its own if it crashes, and be the LAST thing the
# kernel's OOM killer picks (8 Node workers at up to 1.5 GB each can push a
# 16 GB box into OOM; losing a worker is a blip, losing Postgres is the
# "database separated from the server" outage). pm2 restarts a killed worker.
PG_UNIT=""
for cand in postgresql postgresql@16-main postgresql@15-main postgresql@14-main; do
  if systemctl list-unit-files "$cand.service" >/dev/null 2>&1 && systemctl list-unit-files "$cand.service" | grep -q "$cand"; then
    PG_UNIT="$cand"; break
  fi
done
if [ -n "$PG_UNIT" ]; then
  echo "[2/6] Hardening $PG_UNIT.service (auto-restart, OOM protection)..."
  mkdir -p "/etc/systemd/system/$PG_UNIT.service.d"
  cat > "/etc/systemd/system/$PG_UNIT.service.d/ic-watchdog.conf" <<'DROPIN'
[Service]
Restart=on-failure
RestartSec=5s
OOMScoreAdjust=-900
DROPIN
  # Debian's postgresql.service is a wrapper around postgresql@*-main; the
  # real server process lives in the instance unit. Cover it too.
  for inst in $(systemctl list-units --type=service --all --no-legend 'postgresql@*' 2>/dev/null | awk '{print $1}'); do
    mkdir -p "/etc/systemd/system/$inst.d"
    cp "/etc/systemd/system/$PG_UNIT.service.d/ic-watchdog.conf" "/etc/systemd/system/$inst.d/ic-watchdog.conf"
  done
  sed -i "s|^PG_UNIT=.*|PG_UNIT=\${PG_UNIT:-$PG_UNIT}|" /usr/local/bin/ic-watchdog.sh
else
  echo "[2/6] WARNING: no postgresql systemd unit found; skipping Postgres hardening"
fi

# nginx: if it fails to start (Dec 5 2026: a DNS blink during the daily
# restart made the SendGrid vhost's upstream unresolvable and nginx stayed
# down 3.5h), keep retrying every 10s instead of giving up.
mkdir -p /etc/systemd/system/nginx.service.d
cat > /etc/systemd/system/nginx.service.d/ic-watchdog.conf <<'DROPIN'
[Unit]
StartLimitIntervalSec=0

[Service]
Restart=on-failure
RestartSec=10s
DROPIN

# And let the kernel prefer a Node worker over anything else when it must kill.
if [ -f /etc/systemd/system/pm2-root.service ]; then
  mkdir -p /etc/systemd/system/pm2-root.service.d
  cat > /etc/systemd/system/pm2-root.service.d/ic-watchdog.conf <<'DROPIN'
[Service]
OOMScoreAdjust=300
DROPIN
fi

echo "[3/6] Writing systemd service unit..."
cat > /etc/systemd/system/ic-watchdog.service <<'SERVICE'
[Unit]
Description=IndieCrowdfund watchdog (probes /api/health/live and /api/health/ready)
After=network-online.target pm2-root.service
Wants=network-online.target

[Service]
Type=oneshot
# Without these, pm2 inside the script talks to a freshly-spawned daemon
# at a bogus home (observed /etc/.pm2) instead of the real cluster at
# /root/.pm2, making every reload a silent no-op.
Environment="HOME=/root"
Environment="PM2_HOME=/root/.pm2"
ExecStart=/usr/local/bin/ic-watchdog.sh
SERVICE

echo "[4/6] Writing systemd timer unit..."
cat > /etc/systemd/system/ic-watchdog.timer <<'TIMER'
[Unit]
Description=Run ic-watchdog every 30 seconds

[Timer]
OnBootSec=2min
OnUnitActiveSec=30s
AccuracySec=5s
Unit=ic-watchdog.service

[Install]
WantedBy=timers.target
TIMER

echo "[5/6] Reloading systemd and enabling timer..."
systemctl daemon-reload
systemctl enable --now ic-watchdog.timer

echo "[6/6] First probe..."
LIVE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3000/api/health/live || true)
READY=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:3000/api/health/ready || true)
echo "    /api/health/live  -> HTTP ${LIVE:-none}"
echo "    /api/health/ready -> HTTP ${READY:-none}   (404 = deploy the build that adds it)"

echo
echo "Done. Verify:"
echo "  systemctl status ic-watchdog.timer"
echo "  journalctl -t ic-watchdog -f                      # live decisions"
echo "  tail -n 50 /var/lib/ic-watchdog/incidents.log     # outage history"
echo "  curl -fsS http://127.0.0.1:3000/api/health/ready  # should return 200"
echo
echo "Alerts: put a Discord/Slack webhook URL in /etc/ic-watchdog.env (ALERT_WEBHOOK_URL=...)"
echo
echo "To disable temporarily:"
echo "  systemctl stop ic-watchdog.timer"
echo "To re-enable:"
echo "  systemctl start ic-watchdog.timer"
