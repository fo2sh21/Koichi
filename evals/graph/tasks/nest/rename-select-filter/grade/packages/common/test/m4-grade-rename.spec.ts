import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

function walk(dir: string, out: string[]): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

describe('m4 rename grade', () => {
  it('renamed everywhere', async () => {
    const utils = join(__dirname, '..', 'utils');
    const defs = readdirSync(utils).filter(f => f.endsWith('.ts') && /export\s+(function|const)\s+findExceptionFilterMetadata\b/.test(readFileSync(join(utils, f), 'utf8')));
    expect(defs).toHaveLength(1);
    const mod = await import(join(utils, defs[0]));
    expect(typeof mod.findExceptionFilterMetadata).toBe('function');
    expect(mod.selectExceptionFilterMetadata).toBeUndefined();
    const root = join(__dirname, '..', '..');
    const hits = walk(root, []).filter(f => !f.endsWith('m4-grade-rename.spec.ts') && /\bselectExceptionFilterMetadata\b/.test(readFileSync(f, 'utf8')));
    expect(hits).toEqual([]);
  });
});
