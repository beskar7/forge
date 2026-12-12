import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';

import { App } from './app';
import { StaleTab } from './core/stale-tab';

describe('App', () => {
  it('creates the root component with a router outlet', () => {
    TestBed.configureTestingModule({ imports: [App], providers: [provideRouter([])] });
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('router-outlet')).not.toBeNull();
  });
  it('says so when the first page has no script', () => {
    TestBed.configureTestingModule({ imports: [App], providers: [provideRouter([])] });
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[role=alert]')).toBeNull();
    TestBed.inject(StaleTab).failed.set('/hosts');
    fixture.detectChanges();
    expect(el.querySelector('[role=alert]')?.textContent).toContain('could not be loaded');
  });
});
