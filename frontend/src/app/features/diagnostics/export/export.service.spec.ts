import { TestBed } from '@angular/core/testing';
import { Code } from '@connectrpc/connect';

import { KindResourceClient } from '../../../../testing/kind-resource-client';
import { physicalHost } from '../../../../testing/fixtures';
import { FakeSystemClient } from '../../../../testing/system-client';
import { RESOURCE_CLIENT, SYSTEM_CLIENT } from '../../../core/api';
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

  it('gives nothing once it was stopped', async () => {
    const stop = new AbortController();
    const reading = setup(new KindResourceClient()).collect('', stop.signal);
    stop.abort();
    await expect(reading).rejects.toThrow();
  });
});
