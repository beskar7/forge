import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';

import { CapabilitiesService } from '../core/capabilities.service';
import { InventoryStore } from '../core/inventory.store';
import { NamespaceService } from '../core/namespace.service';
import { SessionService } from '../core/session.service';
import { ShellComponent } from './shell.component';

describe('ShellComponent', () => {
  it('builds while its child route is not yet activated', () => {
    // The state on a full page load of a deep link: the child route exists,
    // its snapshot does not.
    const root = {
      snapshot: { url: [], data: {}, paramMap: convertToParamMap({}) },
      firstChild: { snapshot: undefined, firstChild: null },
    };
    TestBed.configureTestingModule({
      imports: [ShellComponent],
      providers: [
        provideRouter([]),
        { provide: ActivatedRoute, useValue: { root } },
        { provide: SessionService, useValue: { authenticated: signal(true) } },
        { provide: CapabilitiesService, useValue: { load: async () => undefined } },
        { provide: NamespaceService, useValue: { refresh: async () => undefined } },
        { provide: InventoryStore, useValue: {} },
      ],
    });
    TestBed.overrideComponent(ShellComponent, { set: { template: '' } });
    expect(() => TestBed.createComponent(ShellComponent)).not.toThrow();
  });
});
