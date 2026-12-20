import { readFileSync } from 'node:fs';

export type User = 'vera' | 'oscar' | 'tessa' | 'ada';

const file = process.env['FORGE_STACK'];
if (!file) {
  throw new Error('FORGE_STACK is not set: run the tests through `make browser-test`');
}

/** What scripts/browser-tests.sh started. */
export const stack = JSON.parse(readFileSync(file, 'utf8')) as {
  /** The console, over TLS. */
  url: string;
  /** The Kubernetes API with admin rights, for the tests themselves. */
  api: string;
  passwords: Record<User, string>;
};
