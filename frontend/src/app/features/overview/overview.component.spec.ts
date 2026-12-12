import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Code } from '@connectrpc/connect';

import { RESOURCE_CLIENT } from '../../core/api';
import { CapabilitiesService } from '../../core/capabilities.service';
import { physicalHost } from '../../../testing/fixtures';
import { KindResourceClient } from '../../../testing/kind-resource-client';
import { OverviewComponent } from './overview.component';

const broken = (name: string) =>
  physicalHost(name, { status: { state: 'Error', errorMessage: `${name} is broken` } });

function setup(client: KindResourceClient) {
  TestBed.configureTestingModule({
    imports: [OverviewComponent],
    providers: [
      provideRouter([]),
      { provide: RESOURCE_CLIENT, useValue: client.asClient() },
      {
        provide: CapabilitiesService,
        useValue: {
          clusterName: () => 'test',
          unavailable: () => false,
          unknown: () => false,
          load: async () => undefined,
        },
      },
    ],
  });
  const f = TestBed.createComponent(OverviewComponent);
  const el = f.nativeElement as HTMLElement;
  const shows = (text: string) =>
    vi.waitFor(() => {
      f.detectChanges();
      expect(el.textContent?.replace(/\s+/g, ' ')).toContain(text);
    });
  return { el, shows };
}

describe('OverviewComponent', () => {
  it('shows the first problems and how many more there are', async () => {
    const hosts = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(broken);
    const { el, shows } = setup(new KindResourceClient({ PhysicalHost: hosts }));
    await shows('a is broken');
    await shows('At least 2 more in Diagnostics');
    expect(el.querySelectorAll('app-problem-list li')).toHaveLength(5);
  });

  it('gives the all-clear only when everything was read', async () => {
    const { el, shows } = setup(new KindResourceClient({ PhysicalHost: [physicalHost('a')] }));
    await shows('No hosts, Beskar7 machines or clusters report problems.');
    expect(el.textContent).not.toContain('could be checked');
  });

  it('says what is missing next to the problems it did find', async () => {
    const client = new KindResourceClient({ PhysicalHost: [broken('a')] });
    client.failList = { kinds: ['Beskar7Machine'], code: Code.PermissionDenied };
    const { el, shows } = setup(client);
    await shows('a is broken');
    await shows('Not all hosts, Beskar7 machines and clusters could be checked.');
    expect(el.textContent).not.toContain('report problems.');
  });
});
