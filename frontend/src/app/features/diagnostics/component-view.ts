import {
  type ComponentHealth,
  ComponentHealth_State,
  type ComponentPod,
} from '../../gen/forge/v1alpha1/system_pb';
import type { Tone } from '../../shared/tone';

const STATES: Readonly<Record<ComponentHealth_State, { label: string; tone: Tone }>> = {
  [ComponentHealth_State.UNSPECIFIED]: { label: 'Unknown', tone: 'unknown' },
  [ComponentHealth_State.HEALTHY]: { label: 'Healthy', tone: 'ready' },
  [ComponentHealth_State.PROGRESSING]: { label: 'Rolling out', tone: 'progress' },
  [ComponentHealth_State.DEGRADED]: { label: 'Degraded', tone: 'warning' },
  [ComponentHealth_State.UNAVAILABLE]: { label: 'Unavailable', tone: 'error' },
  [ComponentHealth_State.STOPPED]: { label: 'Stopped', tone: 'error' },
};

/** A state a newer gateway may add shows as unknown. */
export function stateView(s: ComponentHealth_State): { label: string; tone: Tone } {
  return STATES[s] ?? STATES[ComponentHealth_State.UNSPECIFIED];
}

const PROVIDERS: Readonly<Record<string, string>> = {
  'infrastructure-beskar7': 'Beskar7',
  'cluster-api': 'Cluster API core',
  'bootstrap-kubeadm': 'Kubeadm bootstrap',
  'control-plane-kubeadm': 'Kubeadm control plane',
};

export function componentTitle(c: ComponentHealth): string {
  return PROVIDERS[c.provider] ?? (c.provider || c.deployment);
}

/** Waiting reasons of an ordinary start. */
const STARTING = new Set(['ContainerCreating', 'PodInitializing']);

export function podState(p: ComponentPod): { label: string; tone: Tone } {
  if (p.phase === 'Terminating') {
    return { label: 'Terminating', tone: 'progress' };
  }
  if (p.waitingReason && !STARTING.has(p.waitingReason)) {
    return { label: p.waitingReason, tone: 'error' };
  }
  if (p.ready) {
    return { label: 'Ready', tone: 'ready' };
  }
  return p.phase === 'Failed'
    ? { label: 'Failed', tone: 'error' }
    : {
        label: p.waitingReason || (p.phase === 'Running' ? 'Not ready' : p.phase || 'Unknown'),
        tone: 'warning',
      };
}

export function isoTime(seconds: bigint): string {
  return seconds ? new Date(Number(seconds) * 1000).toISOString() : '';
}
