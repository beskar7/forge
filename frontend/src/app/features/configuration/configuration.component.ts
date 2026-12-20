import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Code, ConnectError } from '@connectrpc/connect';

import { SYSTEM_CLIENT, describeError } from '../../core/api';
import type { ManagerConfiguration } from '../../gen/forge/v1alpha1/system_pb';
import {
  FILE_NAME,
  MAPPED_VERSIONS,
  SETTINGS,
  type Drafts,
  type Setting,
  type Value,
  advice,
  callbackOnly,
  exportValues,
  flagChanges,
  helmCommand,
  isChanged,
  mappedVersion,
  observe,
  otherFlags,
  problem,
  settingsFor,
  splitList,
} from './settings';

/**
 * How the Beskar7 manager is configured, and Helm values for a changed
 * configuration (ADR-0016). Nothing here writes to the cluster.
 */
@Component({
  selector: 'app-configuration',
  templateUrl: './configuration.component.html',
  styleUrl: './configuration.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ConfigurationComponent {
  private readonly client = inject(SYSTEM_CLIENT);

  protected readonly mapped = MAPPED_VERSIONS.join(' and ');
  protected readonly fileName = FILE_NAME;

  protected readonly managers = signal<ManagerConfiguration[] | null>(null);
  protected readonly namespace = signal('');
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly forbidden = signal(false);
  protected readonly notice = signal<string | null>(null);

  private readonly selected = signal('');
  /** What the user typed, by setting; lists stay text until they are used. */
  private readonly input = signal<Readonly<Partial<Record<string, boolean | string>>>>({});

  protected readonly manager = computed(() => {
    const all = this.managers() ?? [];
    return all.find((m) => m.deployment === this.selected()) ?? all[0] ?? null;
  });

  private readonly drafts = computed<Drafts>(() => {
    const out: Record<string, Value> = {};
    for (const s of SETTINGS) {
      const v = this.input()[s.id];
      if (v !== undefined) {
        out[s.id] = typeof v === 'boolean' ? v : s.kind === 'list' ? splitList(v) : v.trim();
      }
    }
    return out;
  });

  protected readonly rows = computed(() => {
    const m = this.manager();
    if (!m) {
      return [];
    }
    return settingsFor(m).map((s) => {
      const observed = observe(s, m, this.namespace());
      const draft = this.drafts()[s.id];
      const changed = isChanged(draft, observed);
      const running = observed.known ? observed.value : undefined;
      return {
        s,
        observed,
        changed,
        touched: draft !== undefined,
        value: draft ?? running,
        /** What the control shows. */
        shown: this.input()[s.id] ?? (Array.isArray(running) ? running.join(', ') : running),
        error: changed && draft !== undefined ? problem(s, draft) : null,
      };
    });
  });

  protected readonly changes = computed(() => this.rows().filter((r) => r.changed).length);
  protected readonly invalid = computed(() => this.rows().some((r) => r.error));

  protected readonly advice = computed(() => {
    const rows = this.rows();
    return advice(
      Object.fromEntries(rows.map((r) => [r.s.id, r.value])),
      new Set(rows.filter((r) => r.changed && !r.error).map((r) => r.s.id)),
    );
  });

  protected readonly others = computed(() => {
    const m = this.manager();
    return m ? otherFlags(m) : [];
  });
  protected readonly lost = computed(() => this.others().filter((f) => f.lost));

  protected readonly callbackOnly = computed(() => {
    const m = this.manager();
    return !!m && callbackOnly(m);
  });

  protected readonly versionKnown = computed(() => mappedVersion(this.manager()?.version ?? ''));

  /** Null while an input is invalid: an invalid value never reaches a file. */
  protected readonly result = computed(() => {
    const m = this.manager();
    if (!m || this.invalid()) {
      return null;
    }
    return {
      ...exportValues(m, this.namespace(), this.drafts()),
      command: helmCommand(m),
      flags: flagChanges(m, this.namespace(), this.drafts()),
    };
  });

  constructor() {
    void this.load();
  }

  protected async load(): Promise<void> {
    if (this.loading()) {
      return;
    }
    this.loading.set(true);
    this.notice.set(null);
    try {
      const res = await this.client.getComponentConfiguration({});
      this.namespace.set(res.namespace);
      this.managers.set(res.managers);
      this.error.set(null);
      this.forbidden.set(false);
    } catch (err) {
      this.managers.set(null);
      this.forbidden.set(err instanceof ConnectError && err.code === Code.PermissionDenied);
      this.error.set(describeError(err));
    } finally {
      this.loading.set(false);
    }
  }

  protected select(event: Event): void {
    this.selected.set((event.target as HTMLSelectElement).value);
    this.discard();
  }

  protected onText(s: Setting, known: boolean, event: Event): void {
    const text = (event.target as HTMLInputElement).value;
    if (!known && !(s.kind === 'list' ? splitList(text).length : text.trim())) {
      // Erasing the text of an unreadable setting must not mean "remove it".
      this.reset(s);
    } else {
      this.put(s, text);
    }
  }

  /** Exports an unreadable setting as empty, which turns it off. */
  protected clear(s: Setting): void {
    this.put(s, '');
  }

  protected onBool(s: Setting, event: Event): void {
    const v = (event.target as HTMLSelectElement).value;
    if (v === '') {
      this.reset(s);
    } else {
      this.put(s, v === 'true');
    }
  }

  private put(s: Setting, v: boolean | string): void {
    this.notice.set(null);
    this.input.update((i) => ({ ...i, [s.id]: v }));
  }

  protected reset(s: Setting): void {
    this.notice.set(null);
    this.input.update((i) => {
      const next = { ...i };
      delete next[s.id];
      return next;
    });
  }

  protected discard(): void {
    this.notice.set(null);
    this.input.set({});
  }

  protected display(v: Value | undefined): string {
    if (typeof v === 'boolean') {
      return v ? 'On' : 'Off';
    }
    return (Array.isArray(v) ? v.join(', ') : v) || 'Not set';
  }

  protected async copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this.notice.set('Copied to the clipboard.');
    } catch {
      this.notice.set('The browser did not allow copying. Select the text instead.');
    }
  }

  protected download(yaml: string): void {
    const url = URL.createObjectURL(new Blob([yaml], { type: 'application/yaml' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = FILE_NAME;
    a.click();
    URL.revokeObjectURL(url);
    this.notice.set(`Downloaded ${FILE_NAME}. Nothing was changed in the cluster.`);
  }
}
