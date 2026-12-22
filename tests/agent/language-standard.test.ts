import { describe, expect, it } from 'vitest';
import { checkConstraints } from '../../src/agent/validate';

const arch = (language: string) => ({ platform: { cloudKey: 'azure' }, components: [{ id: 'svc', kind: 'service', language, technology: '', hosting: '' }] }) as any;
const problems = (language: string, value: string) => checkConstraints(arch(language), [{ category: 'language', value }] as any);

describe('organization language standard', () => {
  it('accepts every language of a standard that names several', () => {
    for (const l of ['TypeScript', '.NET', '.NET 8']) expect(problems(l, 'TypeScript, .NET')).toEqual([]);
    expect(problems('Go', 'Java 21 or Go')).toEqual([]);
  });
  it('still reports a language outside the standard', () => {
    expect(problems('Python 3.21', 'Java 21')).toHaveLength(1);
    expect(problems('Python', 'TypeScript, .NET')).toHaveLength(1);
  });
});
