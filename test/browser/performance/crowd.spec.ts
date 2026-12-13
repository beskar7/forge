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
  const accepted = new Map<TLSSocket, string>();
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
            s.once('data', (d) => {
              const text = d.toString('latin1');
              answers.push(text.slice(9, 12));
              if (text.slice(9, 12) === '200') accepted.set(s, text);
              s.pause(); // and never read again
              resolve();
            });
            s.write(Buffer.concat([Buffer.from(`${head}\r\n\r\n`), frame, body]));
          }),
      ),
    );
    await ctx.dispose();
  }
  sockets.forEach((s) => s.on('error', () => undefined));
  // A stream can end while the others are still being opened (the API
  // server may close a watch), and its place goes to a later request. So
  // the gateway's limit is on streams open at once, not on answers: count
  // the accepted streams that have ended (their last chunk sits in the
  // socket's buffer; read() takes it without resuming the stream).
  const ended = [...accepted].filter(([s, first]) => {
    const rest = [first];
    for (let chunk = s.read(); chunk; chunk = s.read()) rest.push(chunk.toString('latin1'));
    const body = rest.join('').split('\r\n\r\n').slice(1).join('\r\n\r\n');
    return /(^|\r\n)0\r\n\r\n/.test(`${body}\r\n\r\n`);
  }).length;
  const ok = answers.filter((a) => a === '200').length;
  const refused = answers.filter((a) => a === '429').length;
  console.log(`${ok} streams accepted (${ended} of them ended), ${refused} refused`);
  expect(ok + refused).toBe(480);
  expect(ok).toBeGreaterThanOrEqual(400); // the limit was reached
  expect(ok - ended).toBeLessThanOrEqual(400); // and never passed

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
    `400 unread streams, ${changes} changes: a console opens in ${Date.now() - start} ms`,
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
