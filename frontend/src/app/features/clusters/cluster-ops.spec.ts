import { capiMachine, cluster, group } from '../../../testing/cluster-fixtures';
import {
  controlPlaneOwner,
  machineDeleteEffects,
  noScaleReason,
  parseReplicas,
  pauseEffects,
  scaleEffects,
  withPaused,
  withReplicas,
} from './cluster-ops';
import { PAUSED_ANNOTATION, isPaused, machinesPaused } from './cluster-view';

const md = () => group('MachineDeployment', 'workers');

describe('scaling', () => {
  it('reads only whole numbers', () => {
    expect(parseReplicas(' 3 ')).toBe(3);
    expect(parseReplicas('0')).toBe(0);
    for (const bad of ['', '-1', '1.5', '1e3', 'x', '10001']) {
      expect(typeof parseReplicas(bad)).toBe('string');
    }
  });

  it('says what happens to servers', () => {
    expect(scaleEffects(md(), 2, false)).toEqual([]);
    expect(scaleEffects(md(), 3, false).join(' ')).toContain('creates 1 machine.');
    expect(scaleEffects(md(), 4, false).join(' ')).toContain('overwrites');
    const none = scaleEffects(md(), 0, true).join(' ');
    expect(none).toContain('picks 2 machines to delete');
    expect(none).toContain('No machine of this deployment is left');
    expect(none).toContain('happens when it is resumed');
    const auto = md();
    auto.metadata.annotations = {
      'cluster.x-k8s.io/cluster-api-autoscaler-node-group-max-size': '5',
    };
    expect(scaleEffects(auto, 3, false).join(' ')).toContain('autoscaler');
  });

  it('leaves deployments of a topology and ones being deleted alone', () => {
    expect(noScaleReason(md())).toBeNull();
    const owned = md();
    owned.metadata.labels = { 'topology.cluster.x-k8s.io/owned': '' };
    expect(noScaleReason(owned)).toContain('topology');
    const going = md();
    going.metadata.deletionTimestamp = '2026-01-01T00:00:00Z';
    expect(noScaleReason(going)).toContain('being deleted');
  });

  it('changes only the count', () => {
    const d = md();
    const next = withReplicas(d, 5);
    expect(next).toEqual({ ...d, spec: { ...d.spec, replicas: 5 } });
    expect(d.spec?.replicas).toBe(2);
  });
});

describe('pausing', () => {
  it('pauses through spec.paused and resumes from both forms', () => {
    const c = cluster();
    const paused = withPaused(c, true);
    expect(machinesPaused(paused)).toBe(true);
    expect(machinesPaused(c)).toBe(false);
    paused.metadata.annotations = { [PAUSED_ANNOTATION]: '', keep: 'x' };
    const resumed = withPaused(paused, false);
    expect(isPaused(resumed)).toBe(false);
    expect(resumed.metadata.annotations).toEqual({ keep: 'x' });
  });

  it('knows that the annotation alone does not pause machines', () => {
    const c = cluster();
    c.metadata.annotations = { [PAUSED_ANNOTATION]: '' };
    expect(machinesPaused(c)).toBe(false);
    expect(pauseEffects(c).join(' ')).toContain('machines were never paused');
    expect(pauseEffects(withPaused(c, true)).join(' ')).toContain('clusterctl');
    expect(pauseEffects(cluster()).join(' ')).toContain('hosts themselves are not paused');
  });
});

describe('deleting a machine', () => {
  it('says who replaces it', () => {
    const worker = capiMachine('md-0', {}, { owner: ['MachineSet', 'workers-abc'] });
    expect(machineDeleteEffects(worker, false).join(' ')).toContain(
      'MachineSet workers-abc creates a replacement',
    );
    expect(machineDeleteEffects(capiMachine('solo'), true).join(' ')).toMatch(
      /Nothing replaces.*when it is resumed/,
    );
    const pooled = capiMachine('p', {}, { owner: ['MachinePool', 'pool'] });
    expect(machineDeleteEffects(pooled, false).join(' ')).toContain('MachinePool pool manages');
    const cp = capiMachine('cp', { 'cluster.x-k8s.io/control-plane': '' });
    expect(machineDeleteEffects(cp, false).join(' ')).toContain('control plane machine');
  });

  it('recognises a control plane object of any provider', () => {
    const m = capiMachine('cp-0');
    expect(controlPlaneOwner(m)).toBeUndefined();
    m.metadata.ownerReferences = [
      {
        apiVersion: 'controlplane.cluster.x-k8s.io/v1beta2',
        kind: 'KairosControlPlane',
        name: 'prod-cp',
        uid: 'u',
      },
    ];
    expect(controlPlaneOwner(m)).toBe('KairosControlPlane prod-cp');
  });
});
