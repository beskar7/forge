/**
 * The subset of OpenAPI v3 (structural CRD schema) the form renderer
 * understands, and pure helpers over values addressed by paths (ADR-0015).
 */
export interface JsonSchema {
  type?: string;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  additionalProperties?: JsonSchema | boolean;
  enum?: unknown[];
  default?: unknown;
  pattern?: string;
  format?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: boolean;
  exclusiveMaximum?: boolean;
  minItems?: number;
  maxItems?: number;
  nullable?: boolean;
  allOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  $ref?: string;
  'x-kubernetes-int-or-string'?: boolean;
  'x-kubernetes-preserve-unknown-fields'?: boolean;
}

export type FieldKind =
  | 'group'
  | 'string'
  | 'enum'
  | 'integer'
  | 'number'
  | 'boolean'
  | 'int-or-string'
  | 'list'
  | 'objects'
  | 'map'
  | 'unsupported';

export type Path = (string | number)[];
export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export type JsonObject = Record<string, Json>;

/** How the renderer shows a schema. */
export function fieldKind(s: JsonSchema): FieldKind {
  if (s.anyOf || s.oneOf || s.$ref || s.allOf) {
    return 'unsupported';
  }
  if (s['x-kubernetes-int-or-string']) {
    return 'int-or-string';
  }
  if (s['x-kubernetes-preserve-unknown-fields']) {
    return 'unsupported';
  }
  switch (s.type) {
    case 'string':
      return s.enum?.length ? 'enum' : 'string';
    case 'integer':
      return 'integer';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'array': {
      const k = s.items ? fieldKind(s.items) : 'unsupported';
      if (k === 'group') {
        return 'objects';
      }
      return ['string', 'enum', 'integer', 'number', 'int-or-string'].includes(k)
        ? 'list'
        : 'unsupported';
    }
    case 'object': {
      if (s.properties && Object.keys(s.properties).length) {
        return s.additionalProperties ? 'unsupported' : 'group';
      }
      const ap = s.additionalProperties;
      if (ap && typeof ap === 'object' && fieldKind(ap) === 'string') {
        return 'map';
      }
      return 'unsupported';
    }
    default:
      return 'unsupported';
  }
}

/** Dotted path for messages and policy: spec.a.b[0].c */
export function pathString(path: Path): string {
  let out = '';
  for (const p of path) {
    out += typeof p === 'number' ? `[${p}]` : out ? `.${p}` : p;
  }
  return out;
}

/**
 * The policy key of a path: indexes dropped (spec.a.b.c), except that a
 * list entry itself is spec.a.b[] so it does not repeat its list's policy.
 */
export function policyKey(path: Path): string {
  const key = path.filter((p) => typeof p === 'string').join('.');
  return typeof path.at(-1) === 'number' ? `${key}[]` : key;
}

/** "redfishConnection" → "Redfish connection"; "imageURL" → "Image URL". */
export function labelFor(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(' ');
  return words
    .map((w, i) => {
      if (w.length > 1 && w === w.toUpperCase()) {
        return w;
      }
      const lower = w.toLowerCase();
      return i === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
    })
    .join(' ');
}

export function getAt(root: Json | undefined, path: Path): Json | undefined {
  let cur: Json | undefined = root;
  for (const p of path) {
    if (cur === null || typeof cur !== 'object') {
      return undefined;
    }
    cur = (cur as Record<string | number, Json>)[p];
  }
  return cur;
}

/** A copy of root with value set at path, creating objects on the way. */
export function setAt(root: JsonObject, path: Path, value: Json): JsonObject {
  const out = structuredClone(root);
  let cur: Record<string | number, Json> = out;
  path.forEach((p, i) => {
    if (i === path.length - 1) {
      cur[p] = value;
      return;
    }
    const next = cur[p];
    if (next === null || typeof next !== 'object') {
      cur[p] = typeof path[i + 1] === 'number' ? [] : {};
    }
    cur = cur[p] as Record<string | number, Json>;
  });
  return out;
}

/**
 * A copy of root without the value at path. Array items are spliced out.
 * Optional objects left empty are removed too, up to (not including) the
 * root; `required(path)` says whether a key is required by its parent.
 */
export function deleteAt(
  root: JsonObject,
  path: Path,
  required: (path: Path) => boolean = () => false,
): JsonObject {
  const out = structuredClone(root);
  const parentPath = path.slice(0, -1);
  const parent = getAt(out, parentPath);
  const last = path[path.length - 1];
  if (Array.isArray(parent) && typeof last === 'number') {
    parent.splice(last, 1);
    return out;
  }
  if (parent === null || typeof parent !== 'object' || typeof last !== 'string') {
    return out;
  }
  delete (parent as JsonObject)[last];
  // Stop below the top level: an emptied spec stays as spec: {}.
  let p = parentPath;
  while (p.length > 1) {
    const v = getAt(out, p);
    const key = p[p.length - 1];
    if (
      typeof key !== 'string' ||
      v === null ||
      typeof v !== 'object' ||
      Array.isArray(v) ||
      Object.keys(v).length ||
      required(p)
    ) {
      break;
    }
    const pp = p.slice(0, -1);
    delete (getAt(out, pp) as JsonObject)[key];
    p = pp;
  }
  return out;
}

/** The schema of the value at a path below `s`. */
export function schemaAt(s: JsonSchema, path: Path): JsonSchema | undefined {
  let cur: JsonSchema | undefined = s;
  for (const p of path) {
    if (!cur) {
      return undefined;
    }
    if (typeof p === 'number') {
      cur = cur.items;
    } else if (cur.properties?.[p]) {
      cur = cur.properties[p];
    } else if (cur.additionalProperties && typeof cur.additionalProperties === 'object') {
      cur = cur.additionalProperties;
    } else {
      return undefined;
    }
  }
  return cur;
}

/** Whether the last key of path is required by its parent's schema. */
export function isRequired(root: JsonSchema, path: Path): boolean {
  const key = path[path.length - 1];
  if (typeof key !== 'string') {
    return false;
  }
  return !!schemaAt(root, path.slice(0, -1))?.required?.includes(key);
}

/**
 * Validates value against the schema the way the API server would for the
 * structural subset, keyed by pathString. Unsupported parts are not
 * checked: the server-side dry run has the last word.
 */
export function validate(
  s: JsonSchema,
  value: Json | undefined,
  path: Path,
  skip: (path: Path) => boolean = () => false,
): Map<string, string> {
  const errors = new Map<string, string>();
  walk(s, value, path, errors, skip);
  return errors;
}

function walk(
  s: JsonSchema,
  v: Json | undefined,
  path: Path,
  errors: Map<string, string>,
  skip: (path: Path) => boolean,
): void {
  if (v === undefined || (v === null && s.nullable) || (path.length && skip(path))) {
    return;
  }
  const key = pathString(path);
  const kind = fieldKind(s);
  const fail = (m: string) => errors.set(key, m);
  switch (kind) {
    case 'group': {
      if (!isPlainObject(v)) {
        return void fail('Must be an object.');
      }
      for (const r of s.required ?? []) {
        if (v[r] === undefined && !skip([...path, r])) {
          errors.set(pathString([...path, r]), 'Required.');
        }
      }
      for (const [k, cs] of Object.entries(s.properties ?? {})) {
        walk(cs, v[k], [...path, k], errors, skip);
      }
      return;
    }
    case 'map': {
      if (!isPlainObject(v)) {
        return void fail('Must be a map.');
      }
      const vs = s.additionalProperties as JsonSchema;
      for (const [k, cv] of Object.entries(v)) {
        if (k === '') {
          errors.set(pathString([...path, k]), 'A key is required.');
          continue;
        }
        walk(vs, cv, [...path, k], errors, skip);
      }
      return;
    }
    case 'list':
    case 'objects': {
      if (!Array.isArray(v)) {
        return void fail('Must be a list.');
      }
      if (s.minItems !== undefined && v.length < s.minItems) {
        fail(`At least ${s.minItems} ${s.minItems === 1 ? 'entry is' : 'entries are'} required.`);
      } else if (s.maxItems !== undefined && v.length > s.maxItems) {
        fail(`At most ${s.maxItems} entries.`);
      }
      v.forEach((item, i) => walk(s.items!, item, [...path, i], errors, skip));
      return;
    }
    case 'string':
    case 'enum': {
      if (typeof v !== 'string') {
        return void fail('Must be text.');
      }
      if (s.enum && !s.enum.includes(v)) {
        return void fail(`Must be one of ${s.enum.join(', ')}.`);
      }
      if (s.minLength !== undefined && v.length < s.minLength) {
        return void fail(s.minLength === 1 ? 'Required.' : `At least ${s.minLength} characters.`);
      }
      if (s.maxLength !== undefined && v.length > s.maxLength) {
        return void fail(`At most ${s.maxLength} characters.`);
      }
      if (s.pattern && !matches(s.pattern, v)) {
        return void fail(`Does not match the required format (${s.pattern}).`);
      }
      return;
    }
    case 'integer':
    case 'number': {
      if (typeof v !== 'number' || (kind === 'integer' && !Number.isInteger(v))) {
        return void fail(kind === 'integer' ? 'Must be a whole number.' : 'Must be a number.');
      }
      if (s.minimum !== undefined && (s.exclusiveMinimum ? v <= s.minimum : v < s.minimum)) {
        return void fail(`Must be ${s.exclusiveMinimum ? 'more than' : 'at least'} ${s.minimum}.`);
      }
      if (s.maximum !== undefined && (s.exclusiveMaximum ? v >= s.maximum : v > s.maximum)) {
        return void fail(`Must be ${s.exclusiveMaximum ? 'less than' : 'at most'} ${s.maximum}.`);
      }
      return;
    }
    case 'boolean':
      if (typeof v !== 'boolean') {
        fail('Must be true or false.');
      }
      return;
    case 'int-or-string':
      if (typeof v !== 'string' && !(typeof v === 'number' && Number.isInteger(v))) {
        fail('Must be a whole number or text.');
      }
      return;
    default:
      return;
  }
}

function isPlainObject(v: Json): v is JsonObject {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

const patterns = new Map<string, RegExp | null>();

/** Kubernetes patterns are ECMA-262 compatible; one that is not is skipped. */
function matches(pattern: string, v: string): boolean {
  let re = patterns.get(pattern);
  if (re === undefined) {
    try {
      re = new RegExp(pattern, 'u');
    } catch {
      re = null;
    }
    patterns.set(pattern, re);
  }
  return re ? re.test(v) : true;
}
