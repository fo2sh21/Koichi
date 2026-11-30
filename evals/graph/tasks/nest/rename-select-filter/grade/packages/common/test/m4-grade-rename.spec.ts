import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import * as mod from '../utils/select-exception-filter-metadata.util.js';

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
  it('renamed everywhere', () => {
    expect(typeof (mod as any).findExceptionFilterMetadata).toBe('function');
    expect((mod as any).selectExceptionFilterMetadata).toBeUndefined();
    const root = join(__dirname, '..', '..');
    const hits = walk(root, []).filter(f => !f.endsWith('m4-grade-rename.spec.ts') && /\bselectExceptionFilterMetadata\b/.test(readFileSync(f, 'utf8')));
    expect(hits).toEqual([]);
    
  });
});
