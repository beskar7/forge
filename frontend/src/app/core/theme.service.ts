import { DOCUMENT } from '@angular/common';
import { Injectable, effect, inject, signal } from '@angular/core';

export type ThemePreference = 'light' | 'dark' | 'system';

const STORAGE_KEY = 'forge.theme';

/**
 * Applies the Beskar7 light, dark or system theme through the design
 * system's data-theme attribute. Only the preference is persisted.
 */
@Injectable({ providedIn: 'root' })
export class ThemeService {
  private readonly doc = inject(DOCUMENT);
  readonly preference = signal<ThemePreference>(this.read());

  constructor() {
    effect(() => {
      const pref = this.preference();
      const root = this.doc.documentElement;
      if (pref === 'system') {
        root.removeAttribute('data-theme');
      } else {
        root.setAttribute('data-theme', pref);
      }
      try {
        this.doc.defaultView?.localStorage.setItem(STORAGE_KEY, pref);
      } catch {
        // Storage may be unavailable (private mode); the preference then lasts for the tab.
      }
    });
  }

  set(pref: ThemePreference): void {
    this.preference.set(pref);
  }

  cycle(): void {
    const order: ThemePreference[] = ['system', 'light', 'dark'];
    this.preference.set(order[(order.indexOf(this.preference()) + 1) % order.length]);
  }

  private read(): ThemePreference {
    try {
      const v = this.doc.defaultView?.localStorage.getItem(STORAGE_KEY);
      if (v === 'light' || v === 'dark' || v === 'system') {
        return v;
      }
    } catch {
      // ignore
    }
    return 'system';
  }
}
