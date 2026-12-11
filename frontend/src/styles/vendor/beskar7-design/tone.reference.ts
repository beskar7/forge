import type { Tone } from "../tokens/index.ts";

export type { Tone };

// The states the Beskar7 controllers report, lowercased. PhysicalHost:
// Enrolling, Available, InUse, Inspecting, Deploying, Ready, Error, Unknown.
// Beskar7Machine phases: Pending, Inspecting, Provisioning, Provisioned, Failed.
// Provisioning runs: Booting, InProgress, Complete, Failed, Timeout.
const phaseTones: Record<string, Tone> = {
  ready: "ready",
  provisioned: "ready",
  complete: "ready",
  available: "idle",
  inuse: "claimed",
  claimed: "claimed",
  enrolling: "progress",
  inspecting: "progress",
  deploying: "progress",
  provisioning: "progress",
  booting: "progress",
  inprogress: "progress",
  pending: "progress",
  degraded: "warning",
  warning: "warning",
  error: "error",
  failed: "error",
  timeout: "error",
  unknown: "unknown",
};

/** Maps a host, machine or provisioning-run state, as the API writes it, to its tone; anything else is unknown. */
export function phaseTone(phase: string | null | undefined): Tone {
  return phaseTones[(phase ?? "").replace(/[\s_-]/g, "").toLowerCase()] ?? "unknown";
}

/** Whether a tone means work is under way: the one state whose plate pulses. */
export function isBusy(tone: Tone): boolean {
  return tone === "progress";
}

// Written out in full so Tailwind finds every class in the source.

/** Solid tone background: the plate, bars, meters. */
export const toneBg: Record<Tone, string> = {
  ready: "bg-status-ready",
  progress: "bg-status-progress",
  claimed: "bg-accent",
  idle: "bg-status-idle",
  warning: "bg-status-warning",
  error: "bg-status-error",
  unknown: "bg-status-unknown",
};

/** The ink that sits on a tone's fill. */
export const toneOnBg: Record<Tone, string> = {
  ready: "text-status-ink",
  progress: "text-status-ink",
  claimed: "text-on-accent",
  idle: "text-status-ink-dark",
  warning: "text-status-ink-dark",
  error: "text-status-ink",
  unknown: "text-status-ink-dark",
};

/** Tone text on a surface, for the few words and numbers that carry a status themselves. */
export const toneText: Record<Tone, string> = {
  ready: "text-ok",
  progress: "text-info",
  claimed: "text-link",
  idle: "text-sub",
  warning: "text-ink",
  error: "text-danger",
  unknown: "text-muted",
};

/** SVG fill for a plate drawn inline. */
export const toneFill: Record<Tone, string> = {
  ready: "fill-status-ready",
  progress: "fill-status-progress",
  claimed: "fill-accent",
  idle: "fill-status-idle",
  warning: "fill-status-warning",
  error: "fill-status-error",
  unknown: "fill-status-unknown",
};

/** A banner's ground: warning and error take their own tint, the rest sit on the inner well. */
export const toneBanner: Record<Tone, string> = {
  ready: "bg-inner border-line",
  progress: "bg-inner border-line",
  claimed: "bg-inner border-line",
  idle: "bg-inner border-line",
  warning: "bg-warn-bg border-transparent",
  error: "bg-danger-bg border-transparent",
  unknown: "bg-inner border-line",
};
