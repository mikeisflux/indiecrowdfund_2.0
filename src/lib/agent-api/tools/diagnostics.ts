import { z } from "zod";
import { execFile } from "child_process";
import { promisify } from "util";
import { defineTool, SCOPE_AGENT_READ } from "../registry";

const run = promisify(execFile);

/**
 * server_diagnostics: the questions an operator asks over SSH after an
 * outage, as a fixed menu. NOT a shell: every check is a hard-coded command
 * with hard-coded arguments, nothing from the caller reaches a process
 * argument, and each is read-only. Added after the Dec 5 2026 outage, when
 * the only way to learn why nginx was down was to ask a human to paste
 * journalctl output.
 */
const CHECKS = {
  watchdog: "ic-watchdog decisions (journal, last 100), the incidents log, and whether nginx / postgres / the watchdog timer are active",
  nginx: "nginx unit state, config test, the last 60 lines of its error log, and the SendGrid link-branding vhost as currently installed",
  postgres: "postgres unit state and its last 40 journal lines",
  app: "last 120 lines of the pm2 error log and the last 40 of the out log",
  apt: "recent unattended-upgrade / apt history entries (what restarted a service overnight)",
  oom: "kernel out-of-memory kills and the memory picture",
  boots: "reboots and shutdowns (last -x) and uptime",
  disk: "disk usage, biggest directories under the app and /var/log",
} as const;
type Check = keyof typeof CHECKS;

const TIMEOUT = 15_000;
const MAX = 4 * 1024 * 1024;

async function cmd(file: string, args: string[]): Promise<string> {
  try {
    const res = await run(file, args, { timeout: TIMEOUT, maxBuffer: MAX, env: { ...process.env, HOME: "/root", PM2_HOME: "/root/.pm2" } });
    return (res.stdout + (res.stderr ? `\n[stderr] ${res.stderr}` : "")).trim();
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const out = `${e.stdout ?? ""}${e.stderr ? `\n[stderr] ${e.stderr}` : ""}`.trim();
    return out || `(failed: ${e.message ?? String(err)})`;
  }
}
// A fixed pipeline, no caller input anywhere in the string.
const sh = (script: string) => cmd("/bin/sh", ["-c", script]);

function clip(s: string, n = 12_000): string {
  return s.length > n ? `…(${s.length - n} chars trimmed)\n${s.slice(-n)}` : s;
}

const RUNNERS: Record<Check, () => Promise<Record<string, string>>> = {
  watchdog: async () => ({
    units: await sh("for u in nginx postgresql ic-watchdog.timer pm2-root; do printf '%s=%s\\n' \"$u\" \"$(systemctl is-active $u 2>/dev/null)\"; done"),
    incidents: await cmd("tail", ["-n", "60", "/var/lib/ic-watchdog/incidents.log"]),
    journal: await cmd("journalctl", ["-t", "ic-watchdog", "-n", "100", "--no-pager", "-o", "short-iso"]),
    counters: await sh("cd /var/lib/ic-watchdog 2>/dev/null && for f in failures db_failures nginx_failures; do printf '%s=%s\\n' \"$f\" \"$(cat $f 2>/dev/null)\"; done; printf 'actions_in_window=%s\\n' \"$(wc -l < actions 2>/dev/null)\""),
  }),
  nginx: async () => ({
    unit: await cmd("systemctl", ["status", "nginx", "--no-pager", "-n", "20"]),
    configTest: await cmd("nginx", ["-t"]),
    journal: await cmd("journalctl", ["-u", "nginx", "-n", "40", "--no-pager", "-o", "short-iso"]),
    errorLog: await cmd("tail", ["-n", "60", "/var/log/nginx/error.log"]),
    // The vhost that took nginx down on Dec 5 2026. Shown so a reader can
    // confirm it still resolves sendgrid.net at request time (resolver +
    // variable proxy_pass) rather than at startup.
    sendgridVhost: await sh("for f in /etc/nginx/sites-enabled/*; do grep -qi sendgrid \"$f\" 2>/dev/null && { echo \"== $f -> $(readlink -f \"$f\")\"; cat \"$f\"; }; done"),
  }),
  postgres: async () => ({
    unit: await cmd("systemctl", ["status", "postgresql", "--no-pager", "-n", "10"]),
    journal: await cmd("journalctl", ["-u", "postgresql", "-n", "40", "--no-pager", "-o", "short-iso"]),
    ready: await sh("pg_isready -h 127.0.0.1 2>&1; echo exit=$?"),
    connections: await sh("sudo -u postgres psql -At -c \"SELECT state, count(*) FROM pg_stat_activity GROUP BY 1 ORDER BY 2 DESC\" 2>&1; sudo -u postgres psql -At -c 'SHOW max_connections' 2>&1"),
  }),
  app: async () => ({
    pm2: await cmd("pm2", ["ls"]),
    errorLog: await cmd("tail", ["-n", "120", "/var/log/pm2/indiecrowdfund-error.log"]),
    outLog: await cmd("tail", ["-n", "40", "/var/log/pm2/indiecrowdfund-out.log"]),
  }),
  apt: async () => ({
    timers: await sh("systemctl list-timers --all --no-pager 2>/dev/null | grep -E 'apt|certbot|logrotate|ic-watchdog|NEXT'"),
    history: await sh("zgrep -h -A14 'Start-Date' /var/log/apt/history.log /var/log/apt/history.log.*.gz 2>/dev/null | tail -n 140"),
    unattended: await sh("tail -n 60 /var/log/unattended-upgrades/unattended-upgrades.log 2>/dev/null"),
    needrestart: await sh("tail -n 40 /var/log/needrestart.log 2>/dev/null; ls /etc/needrestart/conf.d 2>/dev/null"),
  }),
  oom: async () => ({
    kernel: await sh("dmesg -T 2>/dev/null | grep -i -E 'out of memory|killed process|oom' | tail -n 30"),
    journal: await sh("journalctl -k --since '-7d' --no-pager -o short-iso 2>/dev/null | grep -i -E 'out of memory|killed process|oom' | tail -n 30"),
    memory: await cmd("free", ["-m"]),
    topRss: await sh("ps -eo rss,pid,comm --sort=-rss | head -n 12"),
  }),
  boots: async () => ({
    uptime: await cmd("uptime", []),
    last: await cmd("last", ["-x", "-n", "12"]),
    bootList: await cmd("journalctl", ["--list-boots", "--no-pager"]),
  }),
  disk: async () => ({
    df: await cmd("df", ["-h", "/"]),
    app: await sh("du -sh /root/indiecrowdfund_2.0/.next* /root/indiecrowdfund_2.0/node_modules 2>/dev/null"),
    logs: await sh("du -sh /var/log/pm2 /var/log/nginx /var/log/journal 2>/dev/null"),
    backups: await sh("ls -la /root/nginx-backups 2>/dev/null; ls -d /root/indiecrowdfund_2.0/.next-backup-* 2>/dev/null"),
  }),
};

defineTool({
  name: "server_diagnostics",
  description:
    `Read-only operator checks on the IndieCrowdfund box, as a fixed menu (no shell). checks: ${Object.entries(CHECKS)
      .map(([k, v]) => `${k} = ${v}`)
      .join("; ")}. Use after an outage to see what the watchdog did, why nginx or Postgres was down, whether the kernel killed something, and what unattended updates restarted.`,
  scope: SCOPE_AGENT_READ,
  input: z.object({
    checks: z.array(z.enum(Object.keys(CHECKS) as [Check, ...Check[]])).min(1).max(8).default(["watchdog"]),
  }),
  handler: async (a) => {
    const results: Record<string, Record<string, string>> = {};
    for (const c of a.checks) {
      const out = await RUNNERS[c]();
      results[c] = Object.fromEntries(Object.entries(out).map(([k, v]) => [k, clip(v)]));
    }
    return { checkedAt: new Date().toISOString(), results };
  },
});
