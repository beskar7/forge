import { isScalar, parseAllDocuments, parseDocument, stringify, type Document } from 'yaml';

import type { KubeObject } from '../core/k8s';

/** The object without fields that are not edited through Forge. */
export function editable(o: KubeObject): KubeObject {
  const c = structuredClone(o) as KubeObject & { status?: unknown };
  delete c.status;
  delete (c.metadata as { managedFields?: unknown }).managedFields;
  return c;
}

/** As editable, also without generation, which a spec change always bumps. */
export function forDiff(o: KubeObject): KubeObject {
  const c = editable(o);
  delete (c.metadata as { generation?: unknown }).generation;
  return c;
}

/**
 * YAML 1.1 output quotes values such as "on", "yes" and "2024-01-01", so
 * kubectl (whose parser follows YAML 1.1) reads the copied text the same way.
 */
export function toYaml(o: unknown): string {
  return stringify(o, { lineWidth: 0, version: '1.1' });
}

/** The path of an integer JSON.parse may already have rounded, if any. */
export function unsafeIntegerPath(v: unknown, path = ''): string | null {
  if (typeof v === 'number') {
    return Number.isInteger(v) && !Number.isSafeInteger(v) ? path || '/' : null;
  }
  if (v && typeof v === 'object') {
    for (const [k, e] of Object.entries(v)) {
      const p = unsafeIntegerPath(e, `${path}/${k}`);
      if (p) {
        return p;
      }
    }
  }
  return null;
}

/** The path of a literal "<<" key, which YAML 1.1 would read as a merge. */
export function mergeKeyPath(v: unknown, path = ''): string | null {
  if (v && typeof v === 'object') {
    for (const [k, e] of Object.entries(v)) {
      const p = `${path}/${k}`;
      if (k === '<<' && !Array.isArray(v)) {
        return p;
      }
      const inner = mergeKeyPath(e, p);
      if (inner) {
        return inner;
      }
    }
  }
  return null;
}

/** Refuses values JSON cannot carry (binary, timestamps, infinities). */
function plainJsonPath(v: unknown, path = ''): string | null {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') {
    return null;
  }
  if (typeof v === 'number') {
    return Number.isFinite(v) ? null : path || '/';
  }
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const p = plainJsonPath(v[i], `${path}/${i}`);
      if (p) return p;
    }
    return null;
  }
  if (typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
    for (const [k, e] of Object.entries(v as Record<string, unknown>)) {
      const p = plainJsonPath(e, `${path}/${k}`);
      if (p) return p;
    }
    return null;
  }
  return path || '/';
}

/**
 * The plain JSON value of one parsed YAML document, refusing what would not
 * survive the trip to the API server unchanged. `line` is added to messages
 * so a multi-document file can point at the document.
 */
function documentValue(doc: Document, where = ''): unknown {
  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem) {
    const at = problem.linePos?.[0];
    throw new Error(
      `YAML error${at ? ` on line ${at.line}` : where}: ${problem.message.split('\n')[0]}`,
    );
  }
  let value: unknown;
  try {
    value = doc.toJS();
  } catch (err) {
    throw new Error(`YAML error${where}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const bad = plainJsonPath(value);
  if (bad) {
    throw new Error(
      `${bad} is not a plain JSON value (binary, timestamp or infinite number). Quote it as a string.`,
    );
  }
  const merge = mergeKeyPath(value);
  if (merge) {
    throw new Error(`${merge} is a key named "<<", which YAML 1.1 reads as a merge. Rename it.`);
  }
  const unsafe = unsafeIntegerPath(value);
  if (unsafe) {
    throw new Error(
      `${unsafe} is a number too large for a browser to carry exactly. Quote it as a string, or use kubectl.`,
    );
  }
  return value;
}

/** Parses one YAML document with the rules above. */
export function parseYamlValue(text: string): unknown {
  return documentValue(parseDocument(text, { uniqueKeys: true, version: '1.1' }));
}

/** One document of a multi-document file. */
export interface YamlDoc {
  /** 1-based position among the file's non-empty documents. */
  index: number;
  /** 1-based line where the document starts. */
  line: number;
  value?: unknown;
  error?: string;
}

/**
 * Splits multi-document YAML. Empty documents (a leading or trailing
 * "---", comments only) are skipped; each other document is parsed with
 * the single-object rules, and its error is kept with it.
 */
export function parseYamlDocuments(text: string): YamlDoc[] {
  const docs = parseAllDocuments(text, { uniqueKeys: true, version: '1.1' });
  const list = Array.isArray(docs) ? docs : [docs];
  const out: YamlDoc[] = [];
  for (const doc of list) {
    // A document holding only comments, or the empty one after a final
    // "---", has no contents (or a null scalar without a source).
    const c = doc.contents;
    if (!doc.errors.length && (c === null || (isScalar(c) && c.value === null && !c.source))) {
      continue;
    }
    // The first node, not the document start: that may be a "---" marker
    // or leading comments.
    const start = (c && 'range' in c && c.range ? c.range[0] : undefined) ?? doc.range?.[0] ?? 0;
    const line = lineOf(text, start);
    const entry: YamlDoc = { index: out.length + 1, line };
    try {
      entry.value = documentValue(doc as Document, ` in the document at line ${line}`);
    } catch (err) {
      entry.error = err instanceof Error ? err.message : String(err);
    }
    out.push(entry);
  }
  return out;
}

function lineOf(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
    }
  }
  return line;
}
