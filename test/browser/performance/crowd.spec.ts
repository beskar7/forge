import { connect, type TLSSocket } from 'node:tls';

import { request, type APIRequestContext } from '@playwright/test';

import { expect, sessionOf, test } from '../fixtures.js';
import { hosts, kube } from '../kube.js';
import { stack, type User } from '../stack.js';

const B7 = 'infrastructure.cluster.x-k8s.io';
const LISTS = [
  { group: B7, kind: 'PhysicalHost' },
  { group: B7, kind: 'Beskar7Machine' },
  { group: 'cluster.x-k8s.io', kind: 'Cluster' },
  { group: 'cluster.x-k8s.io', kind: 'Machine' },
];

async function session(user: string) {
  const ctx = await request.newContext({
    baseURL: stack.url,
    ignoreHTTPSErrors: true,
    storageState: sessionOf(user as User),
  });
  const { csrfToken } = (await (await ctx.get('/auth/session')).json()) as { csrfToken: string };
  return { ctx, headers: { Origin: stack.url, 'X-Forge-CSRF': csrfToken } };
}

/** Everything the overview and the problems page load, page by page. */
async function openConsole(ctx: APIRequestContext, headers: Record<string, string>) {
  await Promise.all(
    LISTS.map(async (kind) => {
      let next = '';
      let items = 0;
      do {
        const res = await ctx.post('/forge.v1alpha1.ResourceService/List', {
          headers,
          data: { kind, limit: '500', continue: next },
        });
        expect(res.status(), await res.text().then((t) => t.slice(0, 200))).toBe(200);
        const body = (await res.json()) as { items: unknown[]; continue?: string };
        items += body.items.length;
        next = body.continue ?? '';
      } while (next);
      expect(items).toBeGreaterThanOrEqual(100);
    }),
  );
}

for (const size of [1, 5, 10, 15]) {
  test(`${size} users open the console at once`, async () => {
    const users = Array.from({ length: size }, (_, i) => `crowd-${String(i).padStart(2, '0')}`);
    const ready = await Promise.all(users.map((u) => session(u)));
    const times = await Promise.all(
      ready.map(async ({ ctx, headers }) => {
        const start = Date.now();
        await openConsole(ctx, headers);
        return Date.now() - start;
      }),
    );
    await Promise.all(ready.map(({ ctx }) => ctx.dispose()));
    expect(Math.max(...times)).toBeLessThan(15_000);
    console.log(`${size} users: slowest has everything after ${Math.max(...times)} ms`);
  });
}

// The script that runs this fails when the gateway needs too much memory.
test('clients that do not read their streams cannot fill the memory', async () => {
  const { hostname, port, host } = new URL(stack.url);
  const sockets: TLSSocket[] = [];
  const answers: string[] = [];
  const accepted = new Map<TLSSocket, string>(); // with the first data received
  const first = await session('crowd-00');
  const list = await first.ctx.post('/forge.v1alpha1.ResourceService/List', {
    headers: first.headers,
    data: { kind: LISTS[0], limit: '1' },
  });
  const { resourceVersion } = (await list.json()) as { resourceVersion: string };
  const body = Buffer.from(JSON.stringify({ kind: LISTS[0], resourceVersion }));
  const frame = Buffer.alloc(5);
  frame.writeUInt32BE(body.length, 1);
  for (let user = 0; user < 15; user++) {
    const { ctx, headers } = await session(`crowd-${String(user).padStart(2, '0')}`);
    const cookie = (await ctx.storageState()).cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    const head = [
      'POST /forge.v1alpha1.ResourceService/Watch HTTP/1.1',
      `Host: ${host}`,
      `Cookie: ${cookie}`,
      ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
      'Content-Type: application/connect+json',
      `Content-Length: ${body.length + 5}`,
    ].join('\r\n');
    await Promise.all(
      Array.from(
        { length: 32 },
        () =>
          new Promise<void>((resolve, reject) => {
            const s = connect({ host: hostname, port: Number(port), rejectUnauthorized: false });
            sockets.push(s);
            s.once('error', reject);
            s.once('close', () => reject(new Error('a stream was closed before it was answered')));
            s.once('data', (d) => {
              const text = d.toString('latin1');
              answers.push(text.slice(9, 12));
              if (text.slice(9, 12) === '200') accepted.set(s, text);
              s.pause();
              resolve();
            });
            s.write(Buffer.concat([Buffer.from(`${head}\r\n\r\n`), frame, body]));
          }),
      ),
    );
    await ctx.dispose();
  }
  sockets.forEach((s) => s.on('error', () => undefined));
  // The gateway limits streams open at once, not answers: a stream that
  // ends during the burst frees its place for a later request. None should
  // end (a watch lasts minutes), but CI has seen the proxies in front of the
  // gateway drop one now and then, and answer one request with neither 200
  // nor 429. So read what the accepted sockets have received, briefly, and
  // count a stream as ended when its last chunk arrived or its socket closed.
  // The last chunk of a chunked body, after the headers.
  const complete = (text: string) =>
    /\r\n0\r\n\r\n$/.test(text.slice(text.indexOf('\r\n\r\n') + 2));
  const ended = new Set<TLSSocket>();
  for (const [s, first] of accepted) {
    let text = first;
    if (complete(text)) ended.add(s);
    s.on('data', (d: Buffer) => {
      text += d.toString('latin1');
      if (complete(text)) ended.add(s);
    });
    s.on('end', () => ended.add(s));
    s.on('close', () => ended.add(s));
    if (s.destroyed || s.readableEnded) ended.add(s);
    s.resume();
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  accepted.forEach((_, s) => s.pause()); // and never read again
  const ok = answers.filter((a) => a === '200').length;
  const refused = answers.filter((a) => a === '429').length;
  const other = answers.filter((a) => a !== '200' && a !== '429');
  console.log(
    `${ok} streams accepted (${ended.size} of them ended), ${refused} refused, other answers: ${other.join(' ') || 'none'}`,
  );
  expect(answers).toHaveLength(480);
  expect(ended.size + other.length, 'streams disturbed on the way').toBeLessThanOrEqual(5);
  expect(ok).toBeGreaterThanOrEqual(400 - other.length); // the limit was reached
  expect(ok - ended.size).toBeLessThanOrEqual(400); // and never passed

  const end = Date.now() + 15_000;
  let changes = 0;
  await Promise.all(
    Array.from({ length: 10 }, async (_, n) => {
      for (let i = 0; Date.now() < end; i++, changes++) {
        const name = `site-00-h${String(n * 10 + (i % 10)).padStart(3, '0')}`;
        await kube.patchStatus(hosts('site-00'), name, { errorMessage: `${i} `.repeat(50) });
      }
    }),
  );
  const start = Date.now();
  await openConsole(first.ctx, first.headers);
  console.log(
    `${ok - ended.size} unread streams, ${changes} changes: a console opens in ${Date.now() - start} ms`,
  );
  sockets.forEach((s) => s.destroy());
  await Promise.all(
    Array.from({ length: 100 }, (_, i) =>
      kube.patchStatus(hosts('site-00'), `site-00-h${String(i).padStart(3, '0')}`, {
        errorMessage: null,
      }),
    ),
  );
  await first.ctx.dispose();
});
