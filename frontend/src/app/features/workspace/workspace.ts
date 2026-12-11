import type { KubeObject } from '../../core/k8s';
import type { KindId } from '../../core/kinds';
import { parseYamlDocuments } from '../../shared/yaml';

/** What the gateway serves and permits for one kind (from ListKinds). */
export interface KindRule {
  group: string;
  kind: string;
  namespaced: boolean;
  versions: string[];
  verbs: string[];
}

/** One document of the workspace, resolved against the allowlist. */
export interface Entry {
  index: number;
  line: number;
  /** Set when the document can be reviewed. */
  kind?: KindId;
  namespaced?: boolean;
  /** Verbs the gateway permits for the kind. */
  verbs?: string[];
  /** The object to send: status dropped, namespace filled in. */
  object?: KubeObject;
  /** Why the document cannot be reviewed. */
  error?: string;
  /** kind and name as written, when readable, for refused documents. */
  label?: string;
}

/** kind and namespace/name, for messages and duplicate detection. */
export function entryName(e: Entry): string {
  const o = e.object;
  if (!o) {
    return e.label ?? `Document ${e.index}`;
  }
  const ns = o.metadata.namespace;
  return `${o.kind} ${ns ? `${ns}/` : ''}${o.metadata.name}`;
}

export function groupOf(apiVersion: string): { group: string; version: string } {
  const i = apiVersion.lastIndexOf('/');
  return i < 0
    ? { group: '', version: apiVersion }
    : { group: apiVersion.slice(0, i), version: apiVersion.slice(i + 1) };
}

const CREDENTIAL_HINT =
  'Secrets are never written through the workspace: register hosts and rotate BMC credentials from the host pages, where the password is write-only.';

/**
 * Parses multi-document YAML and checks each document against the kinds
 * the gateway serves and permits. A namespaced object without a namespace
 * takes `defaultNamespace`. Nothing here talks to the cluster.
 */
export function resolveDocuments(
  text: string,
  kinds: KindRule[],
  defaultNamespace: string,
): Entry[] {
  const seen = new Map<string, number>();
  return parseYamlDocuments(text).map((d) => {
    const e: Entry = { index: d.index, line: d.line };
    if (d.error) {
      e.error = d.error;
      return e;
    }
    const v = d.value;
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      e.error = 'A document must be a single object.';
      return e;
    }
    const o = structuredClone(v) as KubeObject & { status?: unknown };
    const md = o.metadata as KubeObject['metadata'] | undefined;
    if (typeof o.kind === 'string' && o.kind) {
      const name = md && typeof md === 'object' && typeof md.name === 'string' ? md.name : '';
      const ns = md && typeof md.namespace === 'string' && md.namespace ? `${md.namespace}/` : '';
      e.label = name ? `${o.kind} ${ns}${name}` : o.kind;
    }
    if (
      typeof o.apiVersion !== 'string' ||
      !o.apiVersion ||
      typeof o.kind !== 'string' ||
      !o.kind
    ) {
      e.error = 'apiVersion and kind are required.';
      return e;
    }
    if (!md || typeof md !== 'object' || typeof md.name !== 'string' || !md.name) {
      e.error = 'metadata.name is required (generateName is not supported).';
      return e;
    }
    const { group, version } = groupOf(o.apiVersion);
    if (group === '' && o.kind === 'Secret') {
      e.error = CREDENTIAL_HINT;
      return e;
    }
    const rule = kinds.find((k) => k.group === group && k.kind === o.kind);
    if (!rule) {
      e.error = `${o.kind} (${o.apiVersion}) is not a kind Forge manages, or the cluster does not serve it.`;
      return e;
    }
    if (rule.versions.length && !rule.versions.includes(version)) {
      e.error = `${o.apiVersion} is not served for ${o.kind}; served: ${rule.versions
        .map((x) => (group ? `${group}/${x}` : x))
        .join(', ')}.`;
      return e;
    }
    if (!rule.verbs.includes('create') && !rule.verbs.includes('update')) {
      e.error = `Forge shows ${o.kind} read-only; it cannot be created or changed here.`;
      return e;
    }
    if (rule.namespaced) {
      md.namespace = md.namespace || defaultNamespace;
      if (!md.namespace) {
        e.error = `${o.kind} ${md.name} needs a namespace: set metadata.namespace, or choose one in the namespace filter.`;
        return e;
      }
    } else if (md.namespace) {
      e.error = `${o.kind} is cluster-scoped; remove metadata.namespace.`;
      return e;
    }
    delete o.status;
    delete (md as { managedFields?: unknown }).managedFields;
    e.kind = { group, kind: o.kind };
    e.namespaced = rule.namespaced;
    e.verbs = rule.verbs;
    e.object = o;
    const key = `${group}/${o.kind}/${md.namespace ?? ''}/${md.name}`;
    const first = seen.get(key);
    if (first !== undefined) {
      e.error = `${entryName(e)} is already document ${first}.`;
      delete e.object;
      return e;
    }
    seen.set(key, e.index);
    return e;
  });
}

/**
 * The object to send as an update: the document, based on the live
 * object's resourceVersion. A document whose uid names another object is
 * refused; the gateway checks the same.
 */
export function desiredUpdate(doc: KubeObject, live: KubeObject): KubeObject {
  const uid = doc.metadata.uid;
  if (uid && uid !== live.metadata.uid) {
    throw new Error(
      `This document's uid is from another ${doc.kind} with the same name (it was deleted and recreated). Remove metadata.uid to update the current one.`,
    );
  }
  const d = structuredClone(doc);
  d.metadata.resourceVersion = live.metadata.resourceVersion;
  return d;
}
