import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { applyJsonPatch } from '../src/index.js';

interface Case { doc: unknown; patch: unknown; expected?: unknown; error?: string; comment?: string; disabled?: boolean }
const require = createRequire(import.meta.url);

describe('JSON Patch', () => {
  // The test suite of the authors of RFC 6902: https://github.com/json-patch/json-patch-tests
  const cases = [ 'tests.json', 'spec_tests.json' ]
    .flatMap((file) => require(`json-patch-test-suite/${file}`) as Case[]).filter(({ disabled, patch }) => !disabled && patch);

  it('has the test suite', () => expect(cases.length).toBeGreaterThan(90));

  it.each(cases.map((entry, i) => [ `${i} ${entry.comment ?? entry.error ?? ''}`, entry ] as const))('%s', (_name, entry) => {
    const before = JSON.stringify(entry.doc);
    if (entry.error === undefined) {
      const result = applyJsonPatch(entry.doc, entry.patch);
      if ('expected' in entry) {
        expect(result).toEqual(entry.expected);
      }
    } else {
      expect(() => applyJsonPatch(entry.doc, entry.patch)).toThrow();
    }
    expect(JSON.stringify(entry.doc)).toBe(before);
  });

  it('can not change prototypes', () => {
    const result = applyJsonPatch({}, [{ op: 'add', path: '/__proto__', value: { polluted: true }}]) as object;
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(JSON.stringify(result)).toBe('{"__proto__":{"polluted":true}}');
    expect(() => applyJsonPatch({}, [{ op: 'add', path: '/constructor/prototype/x', value: 1 }])).toThrow();
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });
});
