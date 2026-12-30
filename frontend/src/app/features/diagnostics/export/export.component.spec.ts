import { type ComponentFixture, TestBed } from '@angular/core/testing';

import { KindResourceClient } from '../../../../testing/kind-resource-client';
import { physicalHost } from '../../../../testing/fixtures';
import { FakeSystemClient } from '../../../../testing/system-client';
import { RESOURCE_CLIENT, SYSTEM_CLIENT } from '../../../core/api';
import { ExportComponent } from './export.component';

function render() {
  const client = new KindResourceClient({ PhysicalHost: [physicalHost('rack-one')] });
  TestBed.configureTestingModule({
    imports: [ExportComponent],
    providers: [
      { provide: RESOURCE_CLIENT, useValue: client.asClient() },
      { provide: SYSTEM_CLIENT, useValue: new FakeSystemClient().asClient() },
    ],
  });
  const f = TestBed.createComponent(ExportComponent);
  f.detectChanges();
  return { client, f, el: f.nativeElement as HTMLElement };
}

const button = (el: HTMLElement, text: string) =>
  [...el.querySelectorAll('button')].find((b) => b.textContent?.includes(text))!;
const shown = (el: HTMLElement) => el.querySelector('textarea')?.value ?? '';

const textOf = (b: Blob) =>
  new Promise((resolve) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.readAsText(b);
  });

async function read(f: ComponentFixture<ExportComponent>, el: HTMLElement) {
  button(el, 'Create the file').click();
  await vi.waitFor(() => {
    f.detectChanges();
    expect(shown(el)).toContain('forge-diagnostic-export');
  });
}

describe('ExportComponent', () => {
  it('shows the text it saves, and builds it again without placeholders', async () => {
    const { f, el } = render();
    await read(f, el);
    expect(shown(el)).toContain('<host-1>');
    expect(shown(el)).not.toContain('rack-one');
    expect(el.textContent).toContain('Read the file before you share it.');

    el.querySelector<HTMLInputElement>('input[type=checkbox]')!.click();
    f.detectChanges();
    expect(shown(el)).toContain('rack-one');
    expect(el.textContent).toContain('Share it only with people who may know them.');

    let saved: Blob | undefined;
    const create = vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
      saved = b as Blob;
      return 'blob:x';
    });
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    button(el, 'Download').click();
    expect(await textOf(saved!)).toBe(shown(el));
    [create, revoke, click].forEach((s) => s.mockRestore());
  });

  it('finds lines of the file', async () => {
    const { f, el } = render();
    await read(f, el);
    const search = el.querySelector<HTMLInputElement>('#export-search')!;
    search.value = 'FORMATVERSION';
    search.dispatchEvent(new Event('input'));
    f.detectChanges();
    expect(el.querySelector('.matches')?.textContent).toContain('"formatVersion": 1');
    expect(el.textContent).toContain('1 line found');
  });

  it('stops reading with the same button', async () => {
    const { client, f, el } = render();
    // Answers only when the call is given up, as a slow server does.
    client.list = (_req: unknown, opts?: { signal?: AbortSignal }) =>
      new Promise((_, reject) =>
        opts?.signal?.addEventListener('abort', () => reject(new Error('stopped'))),
      );
    const b = button(el, 'Create the file');
    b.click();
    f.detectChanges();
    expect(b.textContent).toContain('Stop');
    expect(el.querySelector('[role=status]')?.textContent).toContain('Reading');
    // The second half of a double click.
    b.dispatchEvent(new MouseEvent('click', { detail: 2 }));
    await Promise.resolve();
    f.detectChanges();
    expect(b.textContent).toContain('Stop');
    b.click();
    await vi.waitFor(() => {
      f.detectChanges();
      expect(b.textContent).toContain('Create the file');
    });
    expect(b.isConnected).toBe(true);
    expect(el.querySelector('textarea')).toBeNull();
  });

  it('is about one object on its page, and forgets it on the page of another', async () => {
    const { client, f, el } = render();
    client.objects['PhysicalHost'].push(physicalHost('rack-two'));
    const dialog = el.querySelector('dialog')!;
    dialog.close = vi.fn();
    f.componentRef.setInput('root', { kind: 'PhysicalHost', namespace: 'lab', name: 'rack-one' });
    await read(f, el);
    expect(el.textContent).toContain('lab/rack-one');
    expect(JSON.parse(shown(el)).objects.PhysicalHost).toHaveLength(1);

    // The same object again, as when the page updates.
    f.componentRef.setInput('root', { kind: 'PhysicalHost', namespace: 'lab', name: 'rack-one' });
    f.detectChanges();
    expect(shown(el)).not.toBe('');

    f.componentRef.setInput('root', { kind: 'PhysicalHost', namespace: 'lab', name: 'rack-two' });
    f.detectChanges();
    expect(dialog.close).toHaveBeenCalled();
    expect(el.querySelector('textarea')).toBeNull();
  });

  it('forgets the file when it is closed', async () => {
    const { f, el } = render();
    await read(f, el);
    el.querySelector('dialog')!.dispatchEvent(new Event('close'));
    f.detectChanges();
    expect(el.querySelector('textarea')).toBeNull();
  });
});
