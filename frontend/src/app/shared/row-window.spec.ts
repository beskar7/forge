import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { MoreRowsComponent, ROW_STEP, RowWindow } from './row-window';

describe('RowWindow', () => {
  it('shows the first rows and adds more on request', () => {
    const all = signal(Array.from({ length: ROW_STEP * 2 + 5 }, (_, i) => i));
    const window = new RowWindow(all);
    const f = TestBed.createComponent(MoreRowsComponent);
    f.componentRef.setInput('window', window);
    f.detectChanges();
    document.body.append(f.nativeElement); // for the focus
    const el = f.nativeElement as HTMLElement;
    expect(window.rows()).toHaveLength(ROW_STEP);
    expect(el.textContent).toContain(`Showing the first ${ROW_STEP} of ${ROW_STEP * 2 + 5}`);
    for (const want of [ROW_STEP * 2, ROW_STEP * 2 + 5]) {
      el.querySelector('button')!.click();
      f.detectChanges();
      expect(window.rows()).toHaveLength(want);
    }
    expect(el.querySelector('button')).toBeNull();
    const status = el.querySelector('[role=status]')!;
    expect(status.textContent).toContain(`Showing all ${ROW_STEP * 2 + 5}`);
    expect(document.activeElement).toBe(status);
    all.set([1, 2]);
    expect(window.rows()).toEqual([1, 2]);
  });
});
