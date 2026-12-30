import {
  type GetControllerLogResponse,
  type LogLine,
  LogLine_Kind,
} from '../../../gen/forge/v1alpha1/system_pb';
import type { ComponentNamespace } from '../../../gen/forge/v1alpha1/system_pb';
import { componentTitle } from '../component-view';

export interface LogRow {
  /** Local time with milliseconds; empty for a report of the node. */
  time: string;
  /** The time as the gateway sent it, to the nanosecond. */
  stamp: string;
  level: string;
  tone: 'error' | 'warning' | '';
  text: string;
  /** Forge's own words in place of a line. */
  note: boolean;
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

export function localTime(stamp: string): string {
  const d = new Date(stamp);
  if (!stamp || Number.isNaN(d.getTime())) {
    return '';
  }
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
  );
}

function tone(level: string): LogRow['tone'] {
  if (/^(error|dpanic|panic|fatal)/.test(level)) {
    return 'error';
  }
  return level.startsWith('warn') ? 'warning' : '';
}

export function logRow(l: LogLine): LogRow {
  const row = { time: localTime(l.time), stamp: l.time, level: l.level, tone: tone(l.level) };
  switch (l.kind) {
    case LogLine_Kind.LINE: {
      const fields = l.fields.map((f) => `${f.name}=${f.value}`);
      const text = [l.message, ...fields].filter(Boolean).join('  ');
      return { ...row, text: l.shortened ? `${text} (shortened)` : text, note: false };
    }
    case LogLine_Kind.FRAGMENT:
      return {
        ...row,
        text: 'Not shown: this may be the end of a longer line, and a secret in it could not be recognised.',
        note: true,
      };
    case LogLine_Kind.NODE:
      return { ...row, text: 'The node reported a problem with the log here.', note: true };
    default:
      return { ...row, text: 'A line of a kind this console does not know.', note: true };
  }
}

export function matches(r: LogRow, filter: string): boolean {
  return `${r.time} ${r.level} ${r.text}`.toLowerCase().includes(filter);
}

/** What the reader must know about how complete the lines are. */
export function remarks(res: GetControllerLogResponse, wanted: number): string[] {
  const out: string[] = [];
  if (res.asked < wanted) {
    out.push(
      `The log was too large or too slow to read ${wanted} lines, so only the newest ${res.asked} were read.`,
    );
  }
  if (res.olderLeftOut) {
    out.push('The lines are long: older ones were left out.');
  } else if (res.lines.length + res.failed < res.asked) {
    out.push(
      'There are fewer lines than asked for. Older ones may be in a rotated file, which Kubernetes does not serve, or long lines were counted several times.',
    );
  }
  if (res.failed) {
    out.push(`${res.failed} lines were left out because Forge could not clean them.`);
  }
  return out;
}

export interface Controller {
  /** namespace/deployment */
  id: string;
  namespace: string;
  deployment: string;
  title: string;
  pods: string[];
}

/** The controllers whose logs the user may read. */
export function controllers(namespaces: readonly ComponentNamespace[]): Controller[] {
  return namespaces
    .filter((n) => !n.logsForbidden)
    .flatMap((n) =>
      n.components.map((c) => ({
        id: `${n.namespace}/${c.deployment}`,
        namespace: n.namespace,
        deployment: c.deployment,
        title: componentTitle(c),
        pods: c.pods.map((p) => p.name),
      })),
    );
}
