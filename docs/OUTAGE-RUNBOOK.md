# Outage runbook

What to do when indiecrowdfund.com is down, and what the box now does on
its own before you get there.

## 1. Get it back (60 seconds)

SSH in as root and paste:

```
cd /root/indiecrowdfund_2.0 && if curl -sf -m 5 http://127.0.0.1:3000/api/health/ready >/dev/null; then echo "APP+DB OK locally - restarting nginx"; systemctl restart nginx; elif curl -sf -m 5 http://127.0.0.1:3000/api/health/live >/dev/null; then echo "APP UP, DB UNREACHABLE - restarting postgres + workers"; systemctl restart postgresql; sleep 5; pm2 reload all; else echo "APP DOWN - restarting workers"; pm2 delete indiecrowdfund 2>/dev/null; pm2 start ecosystem.config.js && pm2 save; fi; sleep 20; pm2 ls; curl -s -m 5 -o /dev/null -w 'local ready http=%{http_code}\n' http://127.0.0.1:3000/api/health/ready
```

If that does not end in `http=200`:

| Symptom | Fix |
| --- | --- |
| `df -h /` shows 100% | `pm2 flush && rm -rf /root/indiecrowdfund_2.0/.next-backup-* && journalctl --vacuum-size=200M`, rerun step 1 |
| workers restart-loop after a deploy, error log says a chunk or route is missing | `cd /root/indiecrowdfund_2.0 && B=$(ls -dt .next-backup-* \| head -1) && mv .next .next-broken && mv "$B" .next && pm2 delete indiecrowdfund; pm2 start ecosystem.config.js && pm2 save` |
| `systemctl status postgresql` not active and won't start | `journalctl -u postgresql -n 50`; usually disk full or a bad config edit |
| nothing answers over SSH | reboot from the hosting provider's console |

## 2. Find out when and why

```
tail -n 60 /var/lib/ic-watchdog/incidents.log; echo ---; journalctl -t ic-watchdog --since "-24h" --no-pager | tail -n 60; echo --- OOM; dmesg -T | grep -i -E "out of memory|killed process|oom" | tail -15; echo --- PG; journalctl -u postgresql --since "-24h" --no-pager | tail -n 40; echo --- APP; tail -n 120 /var/log/pm2/indiecrowdfund-error.log
```

`incidents.log` has one line per state change: `DOWN`, `DB-DOWN`, every
`ACTION` the watchdog took, and `RECOVERED` with how long it was out.

## 2b. The Dec 5 2026 outage, for the record

06:24:36 Central, unattended-upgrades started a run that upgraded
`libssl3t64`, `openssl`, `util-linux`, `rsyslog`, `libnghttp2-14`,
`libsqlite3-0` and a dozen related libraries. No nginx package was in it; the
OpenSSL library upgrade is what restarted nginx (nginx links libssl, and
services are restarted after a library they load is replaced). At 06:25:00
systemd stopped nginx mid-run. On the way back up nginx could not resolve
`sendgrid.net` for the SendGrid link-branding vhost
(`/etc/nginx/sites-enabled/url4414.indiecrowdfund.com`), declared the whole
config invalid and did not start. The app, pm2 and Postgres were healthy
throughout. Down 3 hours 27 minutes until a hand reboot at 09:52 Central
(which also moved the box from kernel 6.8.0-139 to 6.8.0-151). The watchdog
of the day had no nginx probe and logged nothing. Nothing else touches nginx:
certbot has no hooks, logrotate only sends a reopen signal.

Expected noise, not an incident: after each deploy the nginx error log shows
a few seconds of `connect() failed (111: Connection refused)` to :3000.
`build-and-swap.sh` deliberately does `pm2 delete` + `pm2 start` rather than
a rolling reload (see its comments), so the app is briefly absent while the
new build's workers boot. The watchdog's 30-second live probe tolerates it.

Three fixes, all in this repo:

- `scripts/fix-nginx-sendgrid-vhost.sh` makes that vhost resolve
  `sendgrid.net` at request time (`resolver` + variable `proxy_pass`), so
  nginx's startup no longer depends on DNS. It also lists whatever restarts
  nginx daily so it can be changed to a reload.
- `scripts/setup-watchdog.sh` gives nginx `Restart=on-failure` so a failed
  start is retried every 10 seconds instead of staying down.
- The watchdog now probes nginx on :80 and restarts it within 30 seconds if
  it is dead while the app is fine.

## 3. What the watchdog does by itself

`scripts/ic-watchdog.sh`, installed by `scripts/setup-watchdog.sh`, runs
every 30 seconds and hits three probes on the box:

- `/api/health/live` on :3000: is the Node event loop answering. No database.
- nginx on :80: is the front door open. Restart at 30s and 90s, reboot at 3 min.
- `/api/health/ready` on :3000: one `SELECT 1` with a 3-second cap. This is
  the one that catches "the database separated from the server".

When `ready` fails it checks Postgres with `pg_isready` and takes the
targeted step, one rung per episode, escalating only if the previous rung
did not fix it:

| Postgres state | 60s | later | last resort |
| --- | --- | --- | --- |
| not running | `systemctl restart postgresql` | restart + `pm2 reload all` | reboot |
| refusing connections (too many) | kill idle sessions older than 2 min | `pm2 reload all`, then restart Postgres | reboot |
| running, app still can't reach it | `pm2 reload all` (stale pool) | restart Postgres + reload | reboot |

Actions are capped at 4 per 10 minutes so a real bug can't thrash the box.
The old liveness ladder (reload at 90s, pm2 daemon restart at 3 min, reboot
at 4.5 min) is unchanged.

The installer also adds systemd drop-ins so Postgres restarts itself on a
crash and gets `OOMScoreAdjust=-900`, while pm2 gets `+300`: if the kernel
has to kill something, it takes a Node worker (pm2 replaces it in seconds),
not the database.

## 4. Install or update the watchdog

After deploying the build that adds `/api/health/ready`:

```
cd /root/indiecrowdfund_2.0 && sudo bash scripts/setup-watchdog.sh && sudo bash scripts/fix-nginx-sendgrid-vhost.sh
```

Safe to re-run. Until that build is deployed the ready probe 404s and the
watchdog simply skips the DB ladder.

## 5. Get told about it

- On the box: `ALERT_WEBHOOK_URL=` in `/etc/ic-watchdog.env` with a Discord
  (Server Settings → Integrations → Webhooks) or Slack incoming webhook. The
  watchdog posts every action and recovery.
- From outside: point a free uptime monitor (UptimeRobot, Better Stack) at
  `https://indiecrowdfund.com/api/health/ready` every minute, alerting on
  anything but HTTP 200. That catches the cases the on-box watchdog can't
  see: nginx, DNS, the provider's network, the whole box being off.
