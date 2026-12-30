import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import { NamespaceService } from '../../../core/namespace.service';
import { SessionService } from '../../../core/session.service';
import { type Collected, type ExportFile, buildExport } from './export-file';
import { ExportService } from './export.service';
import type { Root } from './related';

const MAX_MATCHES = 50;

/** Shows the diagnostic export in full before it is saved (ADR-0026). */
@Component({
  selector: 'app-diagnostic-export',
  templateUrl: './export.component.html',
  styleUrl: './export.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ExportComponent {
  /** Set on the page of an object: the file is about it. Else about the selected namespace. */
  readonly root = input<Root>();

  private readonly service = inject(ExportService);
  private readonly session = inject(SessionService);
  protected readonly ns = inject(NamespaceService);

  protected readonly placeholders = signal(true);
  protected readonly reading = signal(false);
  protected readonly notice = signal('');
  protected readonly search = signal('');
  private readonly data = signal<Collected | null>(null);
  private reader: AbortController | null = null;
  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');

  protected readonly file = computed<ExportFile | null>(() => {
    const d = this.data();
    return d && buildExport(d, { placeholders: this.placeholders() });
  });

  protected readonly matches = computed(() => {
    const text = this.search().trim().toLowerCase();
    const lines: { n: number; line: string }[] = [];
    let count = 0;
    if (text) {
      (this.file()?.text ?? '').split('\n').forEach((line, i) => {
        if (line.toLowerCase().includes(text)) {
          count++;
          if (lines.length < MAX_MATCHES) {
            lines.push({ n: i + 1, line: line.trim() });
          }
        }
      });
    }
    return { count, lines };
  });

  protected readonly size = computed(() => {
    const b = this.file()?.bytes ?? 0;
    return b < 1000
      ? `${b} bytes`
      : b < 1e6
        ? `${Math.round(b / 1000)} kB`
        : `${(b / 1e6).toFixed(1)} MB`;
  });

  constructor() {
    inject(DestroyRef).onDestroy(() => this.reader?.abort());
    // The browser's Back can lead to the page of another object, which keeps this component.
    let shown: string | undefined;
    effect(() => {
      const r = this.root();
      const key = r && `${r.kind}/${r.namespace}/${r.name}`;
      if (shown && key !== shown) {
        untracked(() => {
          this.dialog().nativeElement.close();
          this.closed();
        });
      }
      shown = key;
    });
  }

  open(): void {
    this.dialog().nativeElement.showModal();
  }

  /** Nothing of the file is kept once the dialog is closed, by a button or by Escape. */
  protected closed(): void {
    this.reader?.abort();
    this.reader = null;
    this.reading.set(false);
    this.data.set(null);
    this.search.set('');
    this.notice.set('');
    this.placeholders.set(true);
  }

  protected readOrStop(event: MouseEvent): void {
    // The second click of a double click would stop what the first one started.
    if (event.detail > 1) {
      return;
    }
    if (this.reading()) {
      this.reader?.abort();
    } else {
      void this.read();
    }
  }

  private async read(): Promise<void> {
    this.reader?.abort();
    const reader = new AbortController();
    this.reader = reader;
    this.reading.set(true);
    this.notice.set('Reading, for up to a minute…');
    try {
      const root = this.root();
      const data = await this.service.collect(
        root?.namespace ?? this.ns.selected(),
        reader.signal,
        root,
      );
      // Without a session every part would be missing, for one reason.
      if (this.session.state() !== 'expired') {
        this.data.set(data);
        this.notice.set('The file is ready to read. Nothing was saved yet.');
      } else {
        this.notice.set('');
      }
    } catch (err) {
      if (!reader.signal.aborted) {
        this.notice.set('');
        throw err;
      }
      if (this.reader === reader) {
        this.notice.set('Stopped.');
      }
    } finally {
      if (this.reader === reader) {
        this.reader = null;
        this.reading.set(false);
      }
    }
  }

  protected download(file: ExportFile): void {
    const name = `forge-diagnostics-${new Date(this.data()!.readAt).toISOString().slice(0, 19).replaceAll(':', '')}Z.json`;
    const url = URL.createObjectURL(new Blob([file.text], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
    this.notice.set(`Saved ${name} on this computer. It was not sent anywhere.`);
  }
}
