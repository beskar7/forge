import type { Client } from '@connectrpc/connect';

import type { ResourceService } from '../gen/forge/v1alpha1/resource_pb';
import { bootWarnings } from '../core/host-inspection';
import { type KubeObject, decodeObject, encodeObject } from '../core/k8s';
import { type DiffItem, hasChanges, lineDiff, withContext } from './line-diff';
import { forDiff, toYaml } from './yaml';

/** The server's answer to an update dry run, ready to show. */
export interface UpdatePreview {
  diff: DiffItem[];
  changed: boolean;
  paths: string[];
  warnings: string[];
  /** What apply sends. */
  desired: KubeObject;
}

/**
 * Sends desired as an update dry run and diffs the result against base,
 * the version the edit started from (ADR-0006).
 */
export async function previewUpdate(
  client: Client<typeof ResourceService>,
  base: KubeObject,
  desired: KubeObject,
): Promise<UpdatePreview> {
  const res = await client.update({ object: { json: encodeObject(desired) }, dryRun: true });
  const result = res.result?.object ? decodeObject<KubeObject>(res.result.object.json) : desired;
  const lines = lineDiff(toYaml(forDiff(base)), toYaml(forDiff(result)));
  return {
    diff: withContext(lines),
    changed: hasChanges(lines),
    paths: (res.result?.operations ?? []).map((op) => `${op.op} ${op.path}`),
    warnings: [...(res.result?.warnings ?? []), ...bootWarnings(base, result)],
    desired,
  };
}
