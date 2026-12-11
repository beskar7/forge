import { countByState, hostRow, hostStates, queryHosts, type HostQuery } from './host-view';
import { inspectedHost, physicalHost } from '../../../testing/fixtures';

const q = (o: Partial<HostQuery> = {}): HostQuery => ({
  text: '',
  state: '',
  sort: 'name',
  descending: false,
  ...o,
});

describe('hostRow', () => {
  it('flattens state, consumer and hardware', () => {
    const h = inspectedHost('cp0', 'InUse');
    h.spec!.consumerRef = { kind: 'Beskar7Machine', name: 'm-1' };
    const r = hostRow(h);
    expect(r).toMatchObject({
      name: 'cp0',
      namespace: 'lab',
      state: 'InUse',
      consumer: 'Beskar7Machine/m-1',
      hardware: 'Example X1',
      cores: 8,
      memoryGiB: 32,
      diskGB: 480,
    });
  });

  it('flags hosts being deleted', () => {
    const h = physicalHost('a');
    h.metadata.deletionTimestamp = '2026-01-02T00:00:00Z';
    expect(hostRow(h).deleting).toBe(true);
  });
});

describe('queryHosts', () => {
  const rows = [
    inspectedHost('node10', 'Available', 16),
    inspectedHost('node2', 'InUse', 4),
    physicalHost('node1', { status: {} }),
  ].map(hostRow);

  it('sorts names naturally and reverses', () => {
    expect(queryHosts(rows, q()).map((r) => r.name)).toEqual(['node1', 'node2', 'node10']);
    expect(queryHosts(rows, q({ descending: true })).map((r) => r.name)).toEqual([
      'node10',
      'node2',
      'node1',
    ]);
  });

  it('sorts numerically with missing values first', () => {
    expect(queryHosts(rows, q({ sort: 'cores' })).map((r) => r.name)).toEqual([
      'node1',
      'node2',
      'node10',
    ]);
  });

  it('filters by state, including hosts with no state', () => {
    expect(queryHosts(rows, q({ state: 'InUse' })).map((r) => r.name)).toEqual(['node2']);
    expect(queryHosts(rows, q({ state: 'Unknown' })).map((r) => r.name)).toEqual(['node1']);
  });

  it('filters by free text across fields', () => {
    expect(queryHosts(rows, q({ text: 'NODE1' })).map((r) => r.name)).toEqual(['node1', 'node10']);
    expect(queryHosts(rows, q({ text: 'example x1' })).length).toBe(2);
  });

  it('lists states and counts', () => {
    expect(hostStates(rows)).toEqual(['Available', 'InUse', 'Unknown']);
    expect(countByState([...rows, rows[0]])[0]).toEqual({ state: 'Available', count: 2 });
  });

  it('sorts the Age column youngest first when ascending', () => {
    const old = physicalHost('old');
    old.metadata.creationTimestamp = '2025-01-01T00:00:00Z';
    const young = physicalHost('young');
    young.metadata.creationTimestamp = '2026-06-01T00:00:00Z';
    const r = [old, young].map(hostRow);
    expect(queryHosts(r, q({ sort: 'created' })).map((x) => x.name)).toEqual(['young', 'old']);
    expect(queryHosts(r, q({ sort: 'created', descending: true })).map((x) => x.name)).toEqual([
      'old',
      'young',
    ]);
  });
});
