import { TestBed } from '@angular/core/testing';

import type { InspectionReport } from '../../../core/k8s';
import { pciClassName } from '../pci';
import { PciDevicesComponent } from './pci-devices.component';

const gpu = {
  address: '0000:17:00.0',
  vendorID: '10de',
  deviceID: '2331',
  classCode: '030200',
  numaNode: 0,
};
const bridge = {
  address: '0000:00:00.0',
  vendorID: '8086',
  deviceID: '29c0',
  classCode: '060000',
  numaNode: -1,
};

function setup(report: InspectionReport) {
  const f = TestBed.createComponent(PciDevicesComponent);
  f.componentRef.setInput('report', report);
  document.body.appendChild(f.nativeElement);
  f.detectChanges();
  const el = f.nativeElement as HTMLElement;
  const rows = () =>
    [...el.querySelectorAll('tbody tr')].map((r) =>
      [...r.querySelectorAll('td')].map((d) => d.textContent!.trim()),
    );
  const search = (text: string) => {
    const i = el.querySelector('input')!;
    i.value = text;
    i.dispatchEvent(new Event('input'));
    f.detectChanges();
  };
  return { f, el, rows, search };
}

describe('PciDevicesComponent', () => {
  it('lists the devices, with node 0 as a node and -1 as not known', () => {
    const { rows, el } = setup({ pciDevices: [bridge, gpu] });
    expect(rows()).toEqual([
      ['0000:00:00.0', 'Host bridge', '060000', '8086', '29c0', '-'],
      ['0000:17:00.0', '3D controller', '030200', '10de', '2331', '0'],
    ]);
    expect(el.textContent).not.toContain('does not accept');
  });

  it('searches IDs, addresses and kinds', () => {
    const { rows, search, el } = setup({ pciDevices: [bridge, gpu] });
    for (const q of ['10de:2331', '17:00', '3d CONTROLLER', '10de 0302']) {
      search(q);
      expect(rows().map((r) => r[0])).toEqual(['0000:17:00.0']);
    }
    search('nothing');
    expect(el.textContent).toContain('No device matches the search');
    expect(el.textContent).toContain('0 of 2');
  });

  it('draws a long list only when asked to', () => {
    const { rows, el, f } = setup({ pciDevices: Array.from({ length: 60 }, () => gpu) });
    expect(rows().length).toBe(50);
    expect(el.textContent).toContain('60 of 60');
    const all = [...el.querySelectorAll('button')].find((b) => b.textContent!.includes('Show all'));
    all!.click();
    f.detectChanges();
    expect(rows().length).toBe(60);
    expect(document.activeElement).toBe(el.querySelector('.b7-table-wrap'));
  });

  it('tells a missing list from an empty and a discarded one', () => {
    const text = (r: InspectionReport) => {
      const { el } = setup(r);
      expect(el.querySelector('table')).toBeNull();
      expect(el.textContent).toContain('does not accept this report');
      return el.textContent!;
    };
    expect(text({})).toContain('Not reported');
    expect(text({ pciDevices: [] })).toContain('could not read them');
    const bad = text({ pciDevices: [], pciDevicesError: 'entry 3: bad address' });
    expect(bad).toContain('discarded');
    expect(bad).toContain('entry 3: bad address');
    expect(bad).not.toContain('could not read them');
  });
});

describe('pciClassName', () => {
  it('names the subclass, else the class, else nothing', () => {
    expect(pciClassName('010802')).toBe('NVMe controller');
    expect(pciClassName('030300')).toBe('Display controller');
    expect(pciClassName('990000')).toBe('');
    expect(pciClassName(undefined)).toBe('');
  });
});
