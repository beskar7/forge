import { TestBed } from '@angular/core/testing';
import { Code, ConnectError } from '@connectrpc/connect';

import { KindResourceClient } from '../../../../testing/kind-resource-client';
import { physicalHost } from '../../../../testing/fixtures';
import { machine } from '../../../../testing/machine-fixtures';
import { FakeSystemClient } from '../../../../testing/system-client';
import { RESOURCE_CLIENT, SYSTEM_CLIENT } from '../../../core/api';
import type { KubeObject } from '../../../core/k8s';
import { SessionService } from '../../../core/session.service';
import { buildExport } from './export-file';
import { ExportService } from './export.service';

function setup(client: KindResourceClient): ExportService {
  TestBed.configureTestingModule({
    providers: [
      { provide: RESOURCE_CLIENT, useValue: client.asClient() },
      { provide: SYSTEM_CLIENT, useValue: new FakeSystemClient().asClient() },
    ],
  });
  TestBed.inject(SessionService).user.set({
    username: 'oidc:jane',
    displayName: '',
    email: '',
    groups: [],
    expiresAt: 0,
  });
  return TestBed.inject(ExportService);
}

describe('ExportService', () => {
  it('reads one namespace for a user who may read no other, and does not name the user', async () => {
    const client = new KindResourceClient({
      PhysicalHost: [physicalHost('a'), physicalHost('b', {}, 'elsewhere')],
    });
    client.namespacedOnly = ['PhysicalHost', 'PhysicalHostPool'];
    const service = setup(client);
    const data = await service.collect('lab', new AbortController().signal);
    expect(data.objects.PhysicalHost.value.map((h) => h.metadata.name)).toEqual(['a']);
    expect(data.objects.PhysicalHostPool.missing).toBe('not permitted');
    // This gateway is too old to have it: the fake does not either.
    expect(data.managers.missing).toBe('failed');
    for (const placeholders of [true, false]) {
      const { text } = buildExport(data, { placeholders });
      expect(text).not.toContain('jane');
      expect(text).not.toContain('refused');
      expect(text).not.toContain('elsewhere');
    }
  });

  it('says why a list is missing in fixed words', async () => {
    const client = new KindResourceClient();
    client.failList = { kinds: ['Machine'], code: Code.Unimplemented };
    const data = await setup(client).collect('', new AbortController().signal);
    expect(data.objects.Machine).toEqual({ value: [], missing: 'not served' });
  });

  it('reads the namespaces of a host and of the machine that claimed it', async () => {
    const claimed = physicalHost('a', {
      spec: {
        consumerRef: {
          apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
          kind: 'Beskar7Machine',
          namespace: 'team-a',
          name: 'cp-abc',
        },
      },
    });
    const client = new KindResourceClient({
      PhysicalHost: [claimed, physicalHost('b'), physicalHost('c', {}, 'elsewhere')],
      Beskar7Machine: [machine(), machine({ namespace: 'elsewhere' })],
    });
    const service = setup(client);
    const signal = new AbortController().signal;
    const root = { kind: 'PhysicalHost', namespace: 'lab', name: 'a' } as const;
    const data = await service.collect('lab', signal, root);
    expect(data.root).toEqual(root);
    // The other host too: its name can be in a message.
    expect(data.objects.PhysicalHost.value.map((h) => h.metadata.name)).toEqual(['a', 'b']);
    expect(data.objects.Beskar7Machine.value.map((m) => m.metadata.namespace)).toEqual(['team-a']);

    const list = client.list.bind(client);
    client.list = async (req) => {
      if (req.namespace === 'team-a') {
        throw new ConnectError('refused', Code.PermissionDenied);
      }
      return list(req);
    };
    const partly = await service.collect('lab', signal, root);
    expect(partly.objects.Beskar7Machine).toEqual({
      value: [],
      missing: undefined,
      missingElsewhere: 'not permitted',
    });
  });

  it('looks for a pool host that its machine does not name yet', async () => {
    const m = machine(
      {},
      {
        spec: { poolRef: 'rack-a' },
        status: { conditions: [{ type: 'PhysicalHostAssociated', status: 'True' }] },
      },
    );
    const host = physicalHost(
      'cp0',
      {
        spec: {
          consumerPool: 'rack-a',
          consumerRef: {
            apiVersion: 'infrastructure.cluster.x-k8s.io/v1beta2',
            kind: 'Beskar7Machine',
            namespace: 'team-a',
            name: 'cp-abc',
          },
        },
      },
      'hw',
    );
    const pool = {
      ...physicalHost('rack-a'),
      kind: 'PhysicalHostPool',
      spec: { hostNamespaces: ['hw', 'hw-2'] },
    } as unknown as KubeObject;
    delete pool.metadata.namespace;
    const client = new KindResourceClient({
      Beskar7Machine: [m],
      PhysicalHost: [host, physicalHost('other', {}, 'hw'), physicalHost('third', {}, 'hw-2')],
      PhysicalHostPool: [pool],
    });
    const service = setup(client);
    const signal = new AbortController().signal;
    const root = { kind: 'Beskar7Machine', namespace: 'team-a', name: 'cp-abc' } as const;
    const names = async () =>
      (await service.collect('team-a', signal, root)).objects.PhysicalHost.value.map(
        (h) => h.metadata.name,
      );
    // Those that were only searched too: a message can name them.
    expect(await names()).toEqual(['cp0', 'other', 'third']);
    // One that takes hosts from anywhere.
    pool.spec = {};
    expect(await names()).toEqual(['cp0', 'other', 'third']);

    client.namespacedOnly = ['PhysicalHost'];
    const refused = await service.collect('team-a', signal, root);
    expect(refused.objects.PhysicalHost.missingElsewhere).toBe('not permitted');
    expect(refused.events.missingElsewhere).toBe('not permitted');
    expect(buildExport(refused, { placeholders: true }).notes).toContain(
      'PhysicalHost in the other namespace: not permitted',
    );
  });

  it('finds the other namespace although the list of its own failed once', async () => {
    const client = new KindResourceClient({
      Beskar7Machine: [machine()],
      PhysicalHost: [physicalHost('cp0', {}, 'hw')],
    });
    const list = client.list.bind(client);
    client.list = async (req) => {
      if (req.kind?.kind === 'Beskar7Machine' && !req.fieldSelector) {
        throw new ConnectError('down', Code.Unavailable);
      }
      return list(req);
    };
    const root = { kind: 'Beskar7Machine', namespace: 'team-a', name: 'cp-abc' } as const;
    const data = await setup(client).collect('team-a', new AbortController().signal, root);
    expect(data.objects.Beskar7Machine.missing).toBe('failed');
    expect(data.objects.Beskar7Machine.value).toHaveLength(1);
    expect(data.objects.PhysicalHost.value.map((h) => h.metadata.name)).toEqual(['cp0']);
  });

  it('gives nothing once it was stopped', async () => {
    const stop = new AbortController();
    const reading = setup(new KindResourceClient()).collect('', stop.signal);
    stop.abort();
    await expect(reading).rejects.toThrow();
  });
});
