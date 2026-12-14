import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';

import { ActivityService } from '../core/activity.service';
import { CapabilitiesService } from '../core/capabilities.service';
import { InventoryStore } from '../core/inventory.store';
import { NamespaceService } from '../core/namespace.service';
import { SessionService } from '../core/session.service';
import { UserManagementService } from '../core/user-management.service';
import { ShellComponent } from './shell.component';

@Component({ template: 'host page' })
class HostPage {}

const stubs = [
  { provide: SessionService, useValue: { authenticated: signal(true) } },
  { provide: CapabilitiesService, useValue: { load: async () => undefined } },
  { provide: NamespaceService, useValue: { refresh: async () => undefined } },
  { provide: InventoryStore, useValue: {} },
  { provide: UserManagementService, useValue: { load: async () => undefined } },
];

/** Renders only the crumbs, so the test does not depend on the full shell template. */
function crumbsOnly(): void {
  TestBed.overrideComponent(ShellComponent, {
    set: {
      template: `@for (c of crumbs(); track c.url) {<span class="crumb">{{ c.label }}</span>}`,
    },
  });
}

describe('ShellComponent', () => {
  it('shows the full trail when a deep link is the first navigation', async () => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([
          {
            path: '',
            component: ShellComponent,
            children: [
              {
                path: 'hosts',
                data: { breadcrumb: 'Physical hosts' },
                children: [
                  {
                    path: ':namespace/:name',
                    data: { breadcrumbParam: 'name' },
                    component: HostPage,
                  },
                ],
              },
            ],
          },
        ]),
        ...stubs,
      ],
    });
    crumbsOnly();
    const harness = await RouterTestingHarness.create();
    await harness.navigateByUrl('/hosts/lab/cp0');
    harness.detectChanges();
    const labels = [
      ...(harness.fixture.nativeElement as HTMLElement).querySelectorAll('.crumb'),
    ].map((e) => e.textContent);
    expect(labels).toEqual(['Physical hosts', 'cp0']);
  });

  it('builds while its child route is not yet activated', () => {
    // The state during the first navigation: the child route exists, its
    // snapshot does not.
    const root = {
      snapshot: { url: [], data: {}, paramMap: convertToParamMap({}) },
      firstChild: { snapshot: undefined, firstChild: null },
    };
    TestBed.configureTestingModule({
      providers: [provideRouter([]), { provide: ActivatedRoute, useValue: { root } }, ...stubs],
    });
    crumbsOnly();
    expect(() => TestBed.createComponent(ShellComponent)).not.toThrow();
  });

  it('leaves out the pages of kinds the management cluster does not serve', () => {
    const items = { items: signal([]) };
    const unserved = new Set(['beskar7.hostpools', 'capi.clusters']);
    const anyUsable = signal(false);
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        {
          provide: SessionService,
          useValue: {
            authenticated: signal(true),
            state: signal('authenticated'),
            authMode: signal('oidc'),
            user: signal(null),
          },
        },
        {
          provide: CapabilitiesService,
          useValue: {
            load: async () => undefined,
            clusterName: signal('mgmt'),
            error: signal(null),
            unavailable: (id: string) => unserved.has(id),
          },
        },
        {
          provide: NamespaceService,
          useValue: {
            refresh: async () => undefined,
            known: signal([]),
            listable: signal(true),
            selected: signal(''),
          },
        },
        { provide: InventoryStore, useValue: { hosts: items, machines: items, clusters: items } },
        { provide: ActivityService, useValue: { start: () => () => undefined } },
        { provide: UserManagementService, useValue: { load: async () => undefined, anyUsable } },
      ],
    });
    const f = TestBed.createComponent(ShellComponent);
    f.detectChanges();
    const links = () =>
      [...(f.nativeElement as HTMLElement).querySelectorAll('nav a')].map((a) =>
        a.getAttribute('href'),
      );
    expect(links()).toContain('/hosts');
    expect(links()).toContain('/machines');
    expect(links()).toContain('/templates');
    expect(links()).not.toContain('/pools');
    expect(links()).not.toContain('/clusters');
    expect(links()).not.toContain('/users');
    expect(f.nativeElement.textContent).not.toContain('Administration');

    anyUsable.set(true);
    f.detectChanges();
    expect(links()).toContain('/users');
    expect(f.nativeElement.textContent).toContain('Administration');
  });
});
