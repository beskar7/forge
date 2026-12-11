import { TestBed } from '@angular/core/testing';

import { StatusPlateComponent } from './status-plate.component';

function render(label: string, tone?: string): HTMLElement {
  const f = TestBed.createComponent(StatusPlateComponent);
  f.componentRef.setInput('label', label);
  if (tone) {
    f.componentRef.setInput('tone', tone);
  }
  f.detectChanges();
  return (f.nativeElement as HTMLElement).querySelector('span')!;
}

describe('StatusPlateComponent', () => {
  it('shows the exact API state with its tone', () => {
    const el = render('InUse');
    expect(el.textContent?.trim()).toBe('InUse');
    expect(el.classList).toContain('b7-status');
    expect(el.classList).toContain('b7-tone-claimed');
    expect(el.hasAttribute('data-pulse')).toBe(false);
  });

  it('pulses only for progress states', () => {
    expect(render('Inspecting').hasAttribute('data-pulse')).toBe(true);
  });

  it('accepts an explicit tone and labels missing states Unknown', () => {
    const el = render('', 'warning');
    expect(el.textContent?.trim()).toBe('Unknown');
    expect(el.classList).toContain('b7-tone-warning');
  });
});
