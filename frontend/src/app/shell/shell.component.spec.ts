import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';

import { CapabilitiesService } from '../core/capabilities.service';
import { InventoryStore } from '../core/inventory.store';
import { NamespaceService } from '../core/namespace.service';
import { SessionService } from '../core/session.service';
import { ShellComponent } from './shell.component';

@Component({ template: 'host page' })
class HostPage {}

const stubs = [
  { provide: SessionService, useValue: { authenticated: signal(true) } },
  { provide: CapabilitiesService, useValue: { load: async () => undefined } },
  { provide: NamespaceService, useValue: { refresh: async () => undefined } },
  { provide: InventoryStore, useValue: {} },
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
});
