/**
 * Status tones of the Beskar7 design system. States are matched as the API
 * writes them (case, spaces, dashes and underscores ignored); anything
 * unrecognised is "unknown" rather than guessed.
 */
export type Tone = 'ready' | 'progress' | 'claimed' | 'idle' | 'warning' | 'error' | 'unknown';

const tones: Record<string, Tone> = {
  // PhysicalHost states
  ready: 'ready',
  available: 'idle',
  inuse: 'claimed',
  enrolling: 'progress',
  onboarding: 'progress',
  inspecting: 'progress',
  deploying: 'progress',
  cleaning: 'progress',
  error: 'error',
  unknown: 'unknown',
  // Beskar7Machine phases
  pending: 'progress',
  provisioning: 'progress',
  provisioned: 'ready',
  failed: 'error',
  // Cluster API phases
  running: 'ready',
  deleting: 'progress',
  scalingup: 'progress',
  scalingdown: 'progress',
  // Inspection and provisioning runs
  booting: 'progress',
  inprogress: 'progress',
  complete: 'ready',
  completed: 'ready',
  timeout: 'error',
  // Pool claims (ClaimsValid)
  valid: 'ready',
  invalid: 'error',
  poolgrantrevoked: 'error',
  // Generic
  claimed: 'claimed',
  degraded: 'warning',
  warning: 'warning',
};

export function toneOf(state: string | null | undefined): Tone {
  return tones[(state ?? '').replace(/[\s_-]/g, '').toLowerCase()] ?? 'unknown';
}

/** Tone for a condition: True is ready, False is error unless benign, Unknown is unknown. */
export function conditionTone(status: string | undefined, positivePolarity = true): Tone {
  if (status === 'True') {
    return positivePolarity ? 'ready' : 'warning';
  }
  if (status === 'False') {
    return positivePolarity ? 'error' : 'ready';
  }
  return 'unknown';
}
