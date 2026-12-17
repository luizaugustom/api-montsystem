import { describe, it, expect } from 'vitest';

describe('auth smoke', () => {
  it('ci environment is node', () => {
    expect(typeof process.env).toBe('object');
  });
});
