import { computed, signal } from '@angular/core';

import type { KubeObject } from '../../core/k8s';
import { editable } from '../yaml';
import {
  type Json,
  type JsonObject,
  type JsonSchema,
  type Path,
  deleteAt,
  getAt,
  isRequired,
  pathString,
  policyKey,
  setAt,
  validate,
} from './schema';

/** Forge's wording and rules for one field (ADR-0015). */
export interface FieldPolicy {
  label?: string;
  /** Singular name for the entries of a list (for example "Namespace"). */
  item?: string;
  help?: string;
  /** readonly: shown, never edited; hidden: not shown (the value is kept). */
  mode?: 'readonly' | 'hidden';
  /** Why a read-only field cannot be edited here. */
  reason?: string;
  /** A warning about the value being entered, or null. */
  warn?: (value: Json | undefined, live: KubeObject) => string | null;
}

/** Field policies keyed by dotted path without indexes (spec.a.b). */
export type FormPolicy = Record<string, FieldPolicy>;

/** Text the user typed that is not a valid value yet, with the reason. */
interface Raw {
  text: string;
  error: string;
}

/**
 * The state of one schema-derived form: a draft of { spec } edited by
 * path, plus text that does not parse yet. The root schema has a single
 * `spec` property, so every path starts with "spec".
 */
export class FormState {
  readonly root: JsonSchema;
  readonly draft = signal<JsonObject>({});
  readonly raw = signal<ReadonlyMap<string, Raw>>(new Map());
  readonly disabled = signal(false);

  readonly errors = computed(() => {
    // Fields the user cannot edit here are not theirs to fix.
    const e = validate(this.root, this.draft(), [], (p) => !!this.policyAt(p).mode);
    for (const [k, r] of this.raw()) {
      e.set(k, r.error);
    }
    return e;
  });

  constructor(
    specSchema: JsonSchema,
    readonly policy: FormPolicy,
    readonly live: () => KubeObject,
    readonly idPrefix: string,
  ) {
    this.root = { type: 'object', properties: { spec: specSchema } };
  }

  /** Starts again from an object's spec. */
  reset(o: KubeObject): void {
    const spec = (o as { spec?: Json }).spec;
    this.draft.set({
      spec: spec && typeof spec === 'object' && !Array.isArray(spec) ? structuredClone(spec) : {},
    });
    this.raw.set(new Map());
  }

  get(path: Path): Json | undefined {
    return getAt(this.draft(), path);
  }

  set(path: Path, value: Json): void {
    this.clearRaw(path, false);
    this.draft.update((d) => setAt(d, path, value));
  }

  /** Removes a key (pruning optional groups left empty) or an array item. */
  remove(path: Path): void {
    this.clearRaw(path, typeof path[path.length - 1] === 'number');
    this.draft.update((d) => deleteAt(d, path, (p) => isRequired(this.root, p)));
  }

  setRaw(path: Path, text: string, error: string): void {
    this.raw.update((m) => new Map(m).set(pathString(path), { text, error }));
  }

  dropRaw(path: Path): void {
    const key = pathString(path);
    if (this.raw().has(key)) {
      this.raw.update((m) => new Map([...m].filter(([k]) => k !== key)));
    }
  }

  rawAt(path: Path): Raw | undefined {
    return this.raw().get(pathString(path));
  }

  policyAt(path: Path): FieldPolicy {
    return this.policy[policyKey(path)] ?? {};
  }

  /** A DOM id for the field at path. */
  id(path: Path, suffix = ''): string {
    const p = pathString(path).replace(/[^A-Za-z0-9_-]+/g, '-');
    return `${this.idPrefix}-${p}${suffix ? '-' + suffix : ''}`;
  }

  /** Whether the draft differs from the object's spec. */
  dirtyAgainst(o: KubeObject): boolean {
    const spec = (o as { spec?: Json }).spec ?? {};
    return this.raw().size > 0 || JSON.stringify(this.draft()['spec']) !== JSON.stringify(spec);
  }

  /** The object to send: the live object with the draft spec. */
  desired(base: KubeObject): KubeObject {
    // Without status and managedFields (ADR-0006), with the base's
    // resourceVersion as the precondition.
    return { ...editable(base), spec: structuredClone(this.draft()['spec']) } as KubeObject;
  }

  /**
   * Drops typed text for path and everything under it. Removing an array
   * item shifts the items after it, so with `siblings` text typed into any
   * item of that array is dropped too.
   */
  private clearRaw(path: Path, siblings: boolean): void {
    const key = pathString(path);
    const parent = pathString(path.slice(0, -1));
    const gone = (k: string) =>
      k === key ||
      k.startsWith(key + '.') ||
      k.startsWith(key + '[') ||
      (siblings && k.startsWith(parent + '['));
    const m = this.raw();
    if ([...m.keys()].some(gone)) {
      this.raw.set(new Map([...m].filter(([k]) => !gone(k))));
    }
  }
}
