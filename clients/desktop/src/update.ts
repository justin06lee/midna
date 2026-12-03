import type { UpdateView } from "./host";

/** "14:05", or "Dec 3, 14:05" when it wasn't today. */
const at = (ms: number, now: number): string => {
  const d = new Date(ms);
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return new Date(now).toDateString() === d.toDateString() ? time : `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
};

/** What Settings says under "midna for Mac": where the app stands on updating itself, in a line. */
export function updateLine(u: UpdateView, now = Date.now()): string {
  if (!u.supported) return u.why ?? "This build doesn't update itself.";
  if (u.phase === "checking") return "Checking for a newer version…";
  if (u.phase === "downloading") return `Downloading ${u.version ?? "the new version"}…`;
  if (u.phase === "ready")
    return u.auto ? `${u.version} is ready. midna restarts into it by itself when this Mac is quiet.` : `${u.version} is ready. Restart to use it.`;
  if (u.phase === "failed") return `Couldn't update: ${u.error ?? "something went wrong"}. This version keeps running.`;
  if (u.checked_at) return `Up to date, checked ${at(u.checked_at, now)}.`;
  return u.auto ? "Checks for a newer version as it opens and every few hours." : "Not checked yet.";
}
