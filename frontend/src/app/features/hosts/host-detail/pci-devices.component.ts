import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  input,
  signal,
  viewChild,
} from '@angular/core';

import type { InspectionReport } from '../../../core/k8s';
import { pciClassName } from '../pci';

/** A report lists up to 2048 functions; only this many are drawn until all are asked for. */
const FIRST = 50;

/** The PCI functions in an inspection report, or why it lists none. */
@Component({
  selector: 'app-pci-devices',
  templateUrl: './pci-devices.component.html',
  styleUrl: './pci-devices.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PciDevicesComponent {
  readonly report = input.required<InspectionReport>();

  protected readonly text = signal('');
  protected readonly all = signal(false);

  protected readonly devices = computed(() =>
    (this.report().pciDevices ?? []).map((d) => ({
      ...d,
      className: pciClassName(d.classCode),
      ids: `${d.vendorID ?? ''}:${d.deviceID ?? ''}`,
    })),
  );
  protected readonly matching = computed(() => {
    const words = this.text().trim().toLowerCase().split(/\s+/).filter(Boolean);
    return this.devices().filter((d) => {
      const hay = [d.address, d.ids, d.classCode, d.className].join(' ').toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  });
  protected readonly shown = computed(() =>
    this.all() ? this.matching() : this.matching().slice(0, FIRST),
  );

  private readonly table = viewChild<ElementRef<HTMLElement>>('table');

  /** The button goes away, so the focus moves to the list. */
  protected showAll(): void {
    this.all.set(true);
    this.table()?.nativeElement.focus();
  }

  protected onText(e: Event): void {
    this.text.set((e.target as HTMLInputElement).value);
  }
}
