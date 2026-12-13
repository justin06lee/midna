import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, platform, userInfo } from "node:os";
import { join } from "node:path";
import { paths } from "./config.ts";

/**
 * Run midna as a background service of the user's own account: a systemd
 * user unit on Linux, a launchd agent on macOS. It runs as the user — that is
 * what gives the agent the user's signed-in CLIs and the run of the machine.
 */

const LABEL = "sh.midna.daemon";
const UNIT = "midna.service";
export const SELF_IMPROVE_SERVICE = "midna-self-improve.service";
export const SELF_IMPROVE_TIMER = "midna-self-improve.timer";
export const SELF_IMPROVE_CALENDAR_DEFAULT = "*-*-* 03:00:00 Asia/Seoul";

function systemdEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // An SSH session or detached shell that didn't go through PAM may lack XDG_RUNTIME_DIR
  // and DBUS_SESSION_BUS_ADDRESS; conversely, an agy child process points DBUS_SESSION_BUS_ADDRESS
  // at its private agy-keyring bus (which has no org.freedesktop.systemd1). Always target the
  // real user session bus when present so `systemctl --user` works from any shell or job.
  if (platform() === "linux") {
    const uid = userInfo().uid;
    const runtimeDir = `/run/user/${uid}`;
    if (!env.XDG_RUNTIME_DIR && existsSync(runtimeDir)) env.XDG_RUNTIME_DIR = runtimeDir;
    const bus = `${env.XDG_RUNTIME_DIR ?? runtimeDir}/bus`;
    if (existsSync(bus)) env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${bus}`;
  }
  return env;
}

function run(cmd: string[]): { ok: boolean; out: string } {
  const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", env: systemdEnv() });
  return { ok: r.exitCode === 0, out: (r.stdout.toString() + r.stderr.toString()).trim() };
}

function systemdUserDir(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user");
}

function unitPath(name = UNIT): string {
  return join(systemdUserDir(), name);
}

function plistPath(): string {
  return join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const quoteSystemd = (a: string) => (/[\s"\\]/.test(a) ? `"${a.replace(/(["\\])/g, "\\$1")}"` : a);

/**
 * Install and start the service. `command` is how to launch `midna serve`;
 * PATH is captured now so the service finds `claude`, `codex` and friends
 * exactly where this shell does.
 */
export function installService(command: string[], env: Record<string, string> = {}): string[] {
  const notes: string[] = [];
  const allEnv = { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", ...env };
  if (platform() === "darwin") {
    const logs = paths().logs;
    mkdirSync(logs, { recursive: true });
    mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>${command.map((a) => `<string>${xml(a)}</string>`).join("")}</array>
  <key>EnvironmentVariables</key>
  <dict>${Object.entries(allEnv).map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`).join("")}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(join(logs, "midna.log"))}</string>
  <key>StandardErrorPath</key><string>${xml(join(logs, "midna.log"))}</string>
</dict>
</plist>
`;
    const file = plistPath();
    const domain = `gui/${userInfo().uid}`;
    if (existsSync(file)) run(["launchctl", "bootout", `${domain}/${LABEL}`]);
    writeFileSync(file, plist);
    const r = run(["launchctl", "bootstrap", domain, file]);
    if (!r.ok) throw new Error(`launchctl bootstrap failed: ${r.out}`);
    notes.push(`launchd agent installed: ${file}`, `logs: ${join(logs, "midna.log")}`);
    return notes;
  }

  const unit = `[Unit]
Description=midna — personal assistant
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${command.map(quoteSystemd).join(" ")}
${Object.entries(allEnv).map(([k, v]) => `Environment=${quoteSystemd(`${k}=${v}`)}`).join("\n")}
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
`;
  const file = unitPath();
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, unit);
  for (const cmd of [["systemctl", "--user", "daemon-reload"], ["systemctl", "--user", "enable", UNIT], ["systemctl", "--user", "restart", UNIT]]) {
    const r = run(cmd);
    if (!r.ok) throw new Error(`${cmd.join(" ")} failed: ${r.out}`);
  }
  notes.push(`systemd user service installed: ${file}`, `logs: journalctl --user -u midna -f`);
  // Without lingering, user services stop at logout — wrong for an always-on assistant.
  const linger = run(["loginctl", "enable-linger", userInfo().username]);
  notes.push(linger.ok ? "lingering enabled: midna keeps running when you log out" : `to keep midna running after logout, run: sudo loginctl enable-linger ${userInfo().username}`);
  return notes;
}

export function uninstallService(): string[] {
  if (platform() === "darwin") {
    const file = plistPath();
    run(["launchctl", "bootout", `gui/${userInfo().uid}/${LABEL}`]);
    rmSync(file, { force: true });
    return [`removed ${file}`];
  }
  run(["systemctl", "--user", "disable", "--now", UNIT]);
  rmSync(unitPath(), { force: true });
  run(["systemctl", "--user", "daemon-reload"]);
  return [`removed ${unitPath()}`];
}

export function restartService(): boolean {
  if (platform() === "darwin") return run(["launchctl", "kickstart", "-k", `gui/${userInfo().uid}/${LABEL}`]).ok;
  return run(["systemctl", "--user", "restart", UNIT]).ok;
}

export function stopService(): boolean {
  if (platform() === "darwin") return run(["launchctl", "bootout", `gui/${userInfo().uid}/${LABEL}`]).ok;
  return run(["systemctl", "--user", "stop", UNIT]).ok;
}

export function serviceInstalled(): boolean {
  return existsSync(platform() === "darwin" ? plistPath() : unitPath());
}

export function serviceActive(): boolean {
  if (platform() === "darwin") {
    const r = run(["launchctl", "print", `gui/${userInfo().uid}/${LABEL}`]);
    return r.ok && /state\s*=\s*running/i.test(r.out);
  }
  return run(["systemctl", "--user", "is-active", "--quiet", UNIT]).ok;
}

export function serviceState(): { installed: boolean; active: boolean; state: string; pid: number | null } {
  const installed = serviceInstalled();
  if (platform() === "darwin") {
    const r = run(["launchctl", "print", `gui/${userInfo().uid}/${LABEL}`]);
    const active = r.ok && /state\s*=\s*running/i.test(r.out);
    const pidMatch = /\bpid\s*=\s*(\d+)/i.exec(r.out);
    return { installed, active, state: active ? "active" : installed ? "inactive" : "not-installed", pid: pidMatch ? Number(pidMatch[1]) : null };
  }
  const stateRes = run(["systemctl", "--user", "is-active", UNIT]);
  const state = stateRes.out.split("\n")[0]?.trim() || (installed ? "inactive" : "not-installed");
  const active = stateRes.ok && state === "active";
  const pidRes = run(["systemctl", "--user", "show", "-p", "MainPID", "--value", UNIT]);
  const pidNum = Number(pidRes.out.trim());
  return { installed, active, state, pid: Number.isInteger(pidNum) && pidNum > 1 ? pidNum : null };
}

/**
 * Install and enable the quiet overnight systemd user timer for `midna self-improve`.
 * Runs once nightly (03:00 Asia/Seoul by default, an hour after the 02:00 memory dream),
 * Persistent=false so a reboot never triggers a surprise midday run.
 */
export function installSelfImproveTimer(
  command: string[],
  opts: { onCalendar?: string; env?: Record<string, string>; repoDir?: string } = {},
): string[] {
  if (platform() !== "linux") throw new Error("systemd user timers are supported on Linux hosts");
  const calendar = opts.onCalendar ?? SELF_IMPROVE_CALENDAR_DEFAULT;
  const allEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    ...(opts.repoDir ? { MIDNA_REPO_DIR: opts.repoDir } : {}),
    ...(opts.env ?? {}),
  };
  const serviceFile = unitPath(SELF_IMPROVE_SERVICE);
  const timerFile = unitPath(SELF_IMPROVE_TIMER);
  mkdirSync(systemdUserDir(), { recursive: true });

  const service = `[Unit]
Description=midna — autonomous overnight self-improvement
After=network-online.target midna.service

[Service]
Type=oneshot
ExecStart=${command.map(quoteSystemd).join(" ")}
${Object.entries(allEnv).map(([k, v]) => `Environment=${quoteSystemd(`${k}=${v}`)}`).join("\n")}
Nice=10
`;
  const timer = `[Unit]
Description=midna — quiet overnight self-improvement timer

[Timer]
OnCalendar=${calendar}
RandomizedDelaySec=5min
Persistent=false

[Install]
WantedBy=timers.target
`;
  writeFileSync(serviceFile, service);
  writeFileSync(timerFile, timer);
  for (const cmd of [
    ["systemctl", "--user", "daemon-reload"],
    ["systemctl", "--user", "enable", "--now", SELF_IMPROVE_TIMER],
  ]) {
    const r = run(cmd);
    if (!r.ok) throw new Error(`${cmd.join(" ")} failed: ${r.out}`);
  }
  return [
    `systemd service installed: ${serviceFile}`,
    `systemd timer installed and enabled: ${timerFile} (${calendar})`,
    `logs: journalctl --user -u ${SELF_IMPROVE_SERVICE} -n 100`,
  ];
}

export function uninstallSelfImproveTimer(): string[] {
  if (platform() !== "linux") return ["systemd user timers are only installed on Linux"];
  run(["systemctl", "--user", "disable", "--now", SELF_IMPROVE_TIMER]);
  const serviceFile = unitPath(SELF_IMPROVE_SERVICE);
  const timerFile = unitPath(SELF_IMPROVE_TIMER);
  rmSync(timerFile, { force: true });
  rmSync(serviceFile, { force: true });
  run(["systemctl", "--user", "daemon-reload"]);
  return [`removed ${timerFile}`, `removed ${serviceFile}`];
}

export function selfImproveTimerStatus(): {
  installed: boolean;
  enabled: boolean;
  active: boolean;
  nextElapse: string | null;
  unitPath: string;
  timerPath: string;
} {
  const serviceFile = unitPath(SELF_IMPROVE_SERVICE);
  const timerFile = unitPath(SELF_IMPROVE_TIMER);
  const installed = existsSync(timerFile) && existsSync(serviceFile);
  if (platform() !== "linux" || !installed) {
    return { installed, enabled: false, active: false, nextElapse: null, unitPath: serviceFile, timerPath: timerFile };
  }
  const enabled = run(["systemctl", "--user", "is-enabled", "--quiet", SELF_IMPROVE_TIMER]).ok;
  const active = run(["systemctl", "--user", "is-active", "--quiet", SELF_IMPROVE_TIMER]).ok;
  const next = run(["systemctl", "--user", "show", "-p", "NextElapseUSecRealtime", "--value", SELF_IMPROVE_TIMER]);
  const nextElapse = next.ok && next.out && next.out !== "n/a" ? next.out.trim() : null;
  return { installed, enabled, active, nextElapse, unitPath: serviceFile, timerPath: timerFile };
}
