import { capiMachine, cluster, group } from '../../../testing/cluster-fixtures';
import {
  type MachineFacts,
  controlPlaneOwner,
  machineDeleteEffects,
  noScaleReason,
  parseReplicas,
  pauseEffects,
  scaleEffects,
  scaleWaits,
  withPaused,
  withReplicas,
} from './cluster-ops';
import { PAUSED_ANNOTATION } from '../../core/k8s';
import { type CapiMachine, isPaused, machinesPaused } from './cluster-view';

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
    expect(none).toContain('happens once the cluster is resumed');
    expect(none).toContain('may still be running');
    const annotated = md();
    annotated.metadata.annotations = { [PAUSED_ANNOTATION]: '' };
    expect(scaleEffects(annotated, 3, false).join(' ')).toContain('removed from the deployment');
    expect(scaleWaits(md(), false)).toBe('');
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
    const pause = pauseEffects(cluster()).join(' ');
    expect(pause).toContain('hosts themselves are not paused');
    expect(pause).toContain('can still overwrite its disk');
  });
});

describe('deleting a machine', () => {
  const facts = (machine: CapiMachine, over: Partial<MachineFacts> = {}): MachineFacts => ({
    machine,
    clusterPaused: false,
    releasePaused: false,
    ...over,
  });

  it('says which pause holds back what', () => {
    const m = capiMachine('md-0');
    const text = (over: Partial<MachineFacts>) => machineDeleteEffects(facts(m, over)).join(' ');
    expect(text({})).not.toContain('paused');
    expect(text({ clusterPaused: true })).toContain('none of this happens');
    expect(text({ clusterPaused: undefined })).toContain('could not read');
    expect(text({ releasePaused: true })).toContain('nothing replaces the machine, until');
    m.metadata.annotations = { [PAUSED_ANNOTATION]: '' };
    expect(text({})).toContain('not drained, released or replaced until');
  });

  it('says who replaces it', () => {
    const worker = capiMachine('md-0', {}, { owner: ['MachineSet', 'workers-abc'] });
    expect(machineDeleteEffects(facts(worker)).join(' ')).toContain(
      'MachineSet workers-abc creates a replacement',
    );
    expect(machineDeleteEffects(facts(capiMachine('solo'))).join(' ')).toContain(
      'Nothing replaces',
    );
    const pooled = capiMachine('p', {}, { owner: ['MachinePool', 'pool'] });
    expect(machineDeleteEffects(facts(pooled)).join(' ')).toContain('MachinePool pool manages');
    const cp = capiMachine('cp', { 'cluster.x-k8s.io/control-plane': '' });
    expect(machineDeleteEffects(facts(cp)).join(' ')).toContain('control plane machine');
  });

  it('warns that an outdated machine is replaced from the same old template', () => {
    const m = capiMachine('md-0', {}, { owner: ['MachineSet', 'workers-old'] });
    const text = () => machineDeleteEffects(facts(m)).join(' ');
    m.status = { ...m.status, conditions: [{ type: 'UpToDate', status: 'True' }] };
    expect(text()).not.toContain('out of date');
    m.status.conditions = [{ type: 'UpToDate', status: 'False', reason: 'NotUpToDate' }];
    expect(text()).toContain('Unless its deployment uses the OnDelete strategy');
    // An update in place is running; the settings are not the old ones.
    m.status.conditions = [{ type: 'UpToDate', status: 'False', reason: 'Updating' }];
    expect(text()).not.toContain('out of date');
    m.status.conditions = [{ type: 'UpToDate', status: 'False', reason: 'NotUpToDate' }];
    m.metadata.ownerReferences = [];
    expect(text()).not.toContain('out of date');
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
