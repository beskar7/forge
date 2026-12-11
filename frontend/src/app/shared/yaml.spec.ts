import { parseYamlDocuments, parseYamlValue } from './yaml';

describe('parseYamlDocuments', () => {
  it('splits documents, skips empty ones and keeps their lines', () => {
    const docs = parseYamlDocuments('---\na: 1\n---\n# only a comment\n---\nb: 2\nc: 3\n---\n');
    expect(docs.map((d) => [d.index, d.line, d.value])).toEqual([
      [1, 2, { a: 1 }],
      [2, 6, { b: 2, c: 3 }],
    ]);
  });

  it('keeps an error with its document and goes on', () => {
    const docs = parseYamlDocuments('a: 1\n---\nb: [1\n---\nc: 3\n');
    expect(docs).toHaveLength(3);
    expect(docs[0].value).toEqual({ a: 1 });
    expect(docs[1].error).toMatch(/YAML error/);
    expect(docs[2].value).toEqual({ c: 3 });
  });

  it('applies the single-object rules to each document', () => {
    const [big, ts, dup] = parseYamlDocuments(
      'num: 9007199254740993\n---\nt: !!timestamp 2024-01-01\n---\nk: 1\nk: 2\n',
    );
    expect(big.error).toContain('/num is a number too large');
    expect(ts.error).toContain('/t is not a plain JSON value');
    expect(dup.error).toMatch(/YAML error/);
  });

  it('reads YAML 1.1 the way kubectl does', () => {
    expect(parseYamlValue('a: yes\nb: "yes"\n')).toEqual({ a: true, b: 'yes' });
  });
});
