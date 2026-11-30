import { describe, expect, it } from 'vitest';
import { randomStringGenerator } from '../utils/random-string-generator.util.js';

describe('m4 random length grade', () => {
  it('defaults to 21 characters', () => {
    expect(randomStringGenerator()).toHaveLength(21);
  });
  it('accepts a length', () => {
    expect(randomStringGenerator(8)).toHaveLength(8);
    expect(randomStringGenerator(40)).toHaveLength(40);
  });
});
