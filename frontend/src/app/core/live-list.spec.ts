import { DestroyRef, EnvironmentInjector, Injector, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Code } from '@connectrpc/connect';

import { FakeResourceClient } from '../../testing/fake-resource-client';
import { physicalHost } from '../../testing/fixtures';
import type { PhysicalHost } from './k8s';
import { Kinds } from './kinds';
import { backoffDelay, createLiveList, type LiveListOptions } from './live-list';

describe('backoffDelay', () => {
  it('grows exponentially with jitter between half and full cap', () => {
    expect(backoffDelay(0, () => 0)).toBe(500);
    expect(backoffDelay(0, () => 1)).toBe(1000);
    expect(backoffDelay(3, () => 0)).toBe(4000);
    expect(backoffDelay(3, () => 1)).toBe(8000);
  });

  it('caps at 30 seconds', () => {
    expect(backoffDelay(20, () => 1)).toBe(30_000);
    expect(backoffDelay(20, () => 0)).toBe(15_000);
  });
});

function start(client: FakeResourceClient, opts: LiveListOptions = {}) {
  const injector = TestBed.inject(Injector);
  const list = createLiveList<PhysicalHost>(
    client.asClient(),
    Kinds.PhysicalHost,
    opts,
    TestBed.inject(EnvironmentInjector).get(DestroyRef),
    injector,
  );
  TestBed.tick();
  return list;
}

const names = (l: { items: () => PhysicalHost[] }) =>
  l
    .items()
    .map((h) => h.metadata.name)
    .sort();

describe('createLiveList', () => {
  it('lists, then applies watch events from the list resource version', async () => {
    const b = physicalHost('b');
    const client = new FakeResourceClient(
      [[physicalHost('a'), b]],
      [
        [
          { type: 'ADDED', object: physicalHost('c'), rv: '101' },
          { type: 'MODIFIED', object: { ...b, status: { state: 'InUse' } }, rv: '102' },
          { type: 'DELETED', object: physicalHost('a'), rv: '103' },
        ],
      ],
    );
    const l = start(client);
    await vi.waitFor(() => expect(names(l)).toEqual(['b', 'c']));
    expect(l.status()).toBe('live');
    expect(client.watchCalls[0].resourceVersion).toBe('100');
    expect(l.items().find((h) => h.metadata.name === 'b')?.status?.state).toBe('InUse');
  });

  it('resumes a watch the server ended from the last resource version', async () => {
    const client = new FakeResourceClient(
      [[physicalHost('a')]],
      [[{ type: 'BOOKMARK', rv: '150' }, { end: true }], []],
    );
    start(client);
    await vi.waitFor(() => expect(client.watchCalls.length).toBe(2));
    expect(client.watchCalls[1].resourceVersion).toBe('150');
    expect(client.listCalls.length).toBe(1);
  });

  it('backs off when a watch closes at once without events', async () => {
    const client = new FakeResourceClient([[physicalHost('a')]], [[{ end: true }], []]);
    start(client);
    await vi.waitFor(() => expect(client.watchCalls.length).toBe(1));
    await new Promise((r) => setTimeout(r, 100));
    expect(client.watchCalls.length).toBe(1); // first retry waits at least 500 ms
    await vi.waitFor(() => expect(client.watchCalls.length).toBe(2), { timeout: 2000 });
  });

  it('retries a watch the server cancelled (gateway shutting down)', async () => {
    const client = new FakeResourceClient(
      [[physicalHost('a')], [physicalHost('a'), physicalHost('b')]],
      [[{ error: Code.Canceled }], []],
    );
    const l = start(client);
    // Backs off, relists and watches again instead of stopping silently.
    await vi.waitFor(() => expect(client.watchCalls.length).toBe(2), { timeout: 3000 });
    expect(client.listCalls.length).toBe(2);
    await vi.waitFor(() => expect(l.status()).toBe('live'));
    expect(names(l)).toEqual(['a', 'b']);
  });

  it('relists when the resource version expired', async () => {
    const client = new FakeResourceClient(
      [[physicalHost('a')], [physicalHost('b')]],
      [[{ error: Code.OutOfRange }], []],
    );
    const l = start(client);
    await vi.waitFor(() => expect(names(l)).toEqual(['b']));
    expect(client.listCalls.length).toBe(2);
  });

  it.each([Code.PermissionDenied, Code.Unimplemented, Code.NotFound])(
    'stops on terminal error %s',
    async (code) => {
      const client = new FakeResourceClient([code]);
      const l = start(client);
      await vi.waitFor(() => expect(l.status()).toBe('error'));
      expect(l.error()).toBeTruthy();
      await new Promise((r) => setTimeout(r, 20));
      expect(client.listCalls.length).toBe(1);
    },
  );

  it('clears items and relists when the namespace changes', async () => {
    const ns = signal('lab');
    let release!: (v: PhysicalHost[]) => void;
    const pending = new Promise<PhysicalHost[]>((r) => (release = r));
    const client = new FakeResourceClient([[physicalHost('a', {}, 'lab')], pending], [[], []]);
    const l = start(client, { namespace: ns });
    await vi.waitFor(() => expect(names(l)).toEqual(['a']));
    ns.set('other');
    TestBed.tick();
    await vi.waitFor(() => expect(client.listCalls.length).toBe(2));
    expect(l.status()).toBe('loading');
    expect(l.items()).toEqual([]); // nothing from 'lab' while 'other' loads
    release([physicalHost('z', {}, 'other')]);
    await vi.waitFor(() => expect(names(l)).toEqual(['z']));
    expect(client.listCalls.map((c) => c.namespace)).toEqual(['lab', 'other']);
  });

  it('marks the list truncated at the item cap', async () => {
    const client = new FakeResourceClient(
      [[physicalHost('a'), physicalHost('b'), physicalHost('c')]],
      [[]],
    );
    const l = start(client, { maxItems: 2 });
    await vi.waitFor(() => expect(l.status()).toBe('live'));
    expect(l.items().length).toBe(2);
    expect(l.truncated()).toBe(true);
  });
});
