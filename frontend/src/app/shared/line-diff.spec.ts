import { describe, expect, it } from 'vitest';

import { hasChanges, lineDiff, withContext } from './line-diff';

const render = (s: string, t: string) =>
  lineDiff(s, t).map((l) => ({ same: ' ', add: '+', del: '-' })[l.kind] + l.text);

describe('lineDiff', () => {
  it('reports identical texts as unchanged', () => {
    const d = lineDiff('a\nb\n', 'a\nb\n');
    expect(hasChanges(d)).toBe(false);
    expect(d).toHaveLength(2);
  });

  it('finds a changed line in the middle', () => {
    expect(render('a\nb\nc\n', 'a\nB\nc\n')).toEqual([' a', '-b', '+B', ' c']);
  });

  it('handles insertions and deletions', () => {
    expect(render('a\nc\n', 'a\nb\nc\nd\n')).toEqual([' a', '+b', ' c', '+d']);
    expect(render('a\nb\nc\n', 'c\n')).toEqual(['-a', '-b', ' c']);
    expect(render('', 'x\n')).toEqual(['+x']);
  });

  it('aligns on the longest common subsequence', () => {
    expect(render('x\na\ny\nb\n', 'a\nz\nb\n')).toEqual(['-x', ' a', '-y', '+z', ' b']);
  });

  it('falls back to remove-and-add for a huge changed region', () => {
    const a = Array.from({ length: 2500 }, (_, i) => `a${i}`).join('\n');
    const b = Array.from({ length: 2500 }, (_, i) => `b${i}`).join('\n');
    const d = lineDiff(a, b);
    expect(d.filter((l) => l.kind === 'del')).toHaveLength(2500);
    expect(d.filter((l) => l.kind === 'add')).toHaveLength(2500);
  });
});

describe('withContext', () => {
  it('folds unchanged runs outside the context', () => {
    const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n');
    const after = before.replace('l10', 'L10');
    const items = withContext(lineDiff(before, after), 2);
    expect(items[0]).toEqual({ kind: 'skip', count: 8 });
    expect(items.at(-1)).toEqual({ kind: 'skip', count: 7 });
    expect(items.filter((i) => i.kind !== 'skip')).toHaveLength(6);
  });
});
