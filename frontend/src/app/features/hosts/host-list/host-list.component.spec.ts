import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { InventoryStore } from '../../../core/inventory.store';
import type { PhysicalHost } from '../../../core/k8s';
import type { LiveStatus } from '../../../core/live-list';
import { NamespaceService } from '../../../core/namespace.service';
import { inspectedHost, physicalHost } from '../../../../testing/fixtures';
import { HostListComponent } from './host-list.component';

function setup(hosts: PhysicalHost[], status: LiveStatus = 'live', namespace = '') {
  const items = signal(hosts);
  TestBed.configureTestingModule({
    imports: [HostListComponent],
    providers: [
      provideRouter([]),
      {
        provide: InventoryStore,
        useValue: {
          hosts: {
            items,
            status: signal(status),
            error: signal(status === 'error' ? 'Not permitted: list physicalhosts' : null),
            truncated: signal(false),
            updatedAt: signal(null),
            reload: () => undefined,
          },
        },
      },
      { provide: NamespaceService, useValue: { selected: signal(namespace) } },
    ],
  });
  const f = TestBed.createComponent(HostListComponent);
  f.detectChanges();
  return { f, el: f.nativeElement as HTMLElement, items };
}

const names = (el: HTMLElement) =>
  [...el.querySelectorAll('tbody tr td:first-child a')].map((a) => a.textContent?.trim());

describe('HostListComponent', () => {
  it('renders hosts with links to their detail pages', () => {
    const { el } = setup([inspectedHost('b'), inspectedHost('a', 'InUse')]);
    expect(names(el)).toEqual(['a', 'b']);
    expect(el.querySelector('tbody a')?.getAttribute('href')).toBe('/lab/a');
    expect(el.querySelector('.count')?.textContent).toContain('2 of 2');
  });

  it('shows the namespace column only for all namespaces', () => {
    expect(setup([physicalHost('a')]).el.textContent).toContain('Namespace');
    TestBed.resetTestingModule();
    const { el } = setup([physicalHost('a')], 'live', 'lab');
    expect([...el.querySelectorAll('th')].map((t) => t.textContent?.trim())).not.toContain(
      'Namespace',
    );
  });

  it('filters by text and state and can clear filters', () => {
    const { f, el } = setup([inspectedHost('alpha'), inspectedHost('beta', 'InUse')]);
    const search = el.querySelector<HTMLInputElement>('input[type=search]')!;
    search.value = 'zzz';
    search.dispatchEvent(new Event('input'));
    f.detectChanges();
    expect(el.textContent).toContain('No hosts match the filters.');
    el.querySelector<HTMLButtonElement>('p.dim button')!.click();
    f.detectChanges();
    const select = el.querySelector<HTMLSelectElement>('select')!;
    select.value = 'InUse';
    select.dispatchEvent(new Event('change'));
    f.detectChanges();
    expect(names(el)).toEqual(['beta']);
  });

  it('toggles sort direction and exposes aria-sort', () => {
    const { f, el } = setup([inspectedHost('a'), inspectedHost('b')]);
    const nameHeader = el.querySelector('th')!;
    expect(nameHeader.getAttribute('aria-sort')).toBe('ascending');
    nameHeader.querySelector('button')!.click();
    f.detectChanges();
    expect(nameHeader.getAttribute('aria-sort')).toBe('descending');
    expect(names(el)).toEqual(['b', 'a']);
  });

  it('updates live as items change', () => {
    const { f, el, items } = setup([physicalHost('a')]);
    items.set([physicalHost('a'), physicalHost('c')]);
    f.detectChanges();
    expect(names(el)).toEqual(['a', 'c']);
  });

  it('explains empty and error states', () => {
    expect(setup([]).el.textContent).toContain('No physical hosts');
    TestBed.resetTestingModule();
    expect(setup([], 'error').el.textContent).toContain('Not permitted: list physicalhosts');
  });
});
