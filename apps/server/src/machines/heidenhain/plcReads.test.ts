import { describe, expect, it } from 'vitest';
import { MAX_PLC_READ, PLC_READS, plcReadFor } from './plcReads.js';
import { HERMLE_PLC_LAYOUT } from './testSupport.js';

describe('PLC_READS', () => {
  it('has ranges of 1 to 255 bytes, each inside its region of the Hermle TNC7, with one name each', () => {
    for (const read of PLC_READS) {
      expect(read.length).toBeGreaterThanOrEqual(1);
      expect(read.length).toBeLessThanOrEqual(MAX_PLC_READ);
      const region = HERMLE_PLC_LAYOUT[read.region];
      expect(read.address).toBeGreaterThanOrEqual(region.start);
      expect(read.address + read.length).toBeLessThanOrEqual(region.end);
    }
    expect(new Set(PLC_READS.map(read => read.name)).size).toBe(PLC_READS.length);
  });

  it('holds the candidate addresses of the 2026-12-04 recording', () => {
    expect(PLC_READS.map(read => [read.name, read.address, read.length])).toEqual([
      ['feed', 63164, 240], ['spindle', 63404, 240], ['tool', 63884, 240], ['plcVersion', 64124, 240],
      ['program', 64604, 240], ['toolCall', 67004, 240], ['mode', 84284, 240],
      ['running', 48356, 1], ['feedHoldA', 53145, 1], ['feedHoldB', 53604, 1], ['feedHoldWords', 7264, 8],
    ]);
  });

  it('cannot be changed while Chatter runs', () => {
    expect(Object.isFrozen(PLC_READS)).toBe(true);
    expect(PLC_READS.every(read => Object.isFrozen(read))).toBe(true);
    expect(() => (PLC_READS as unknown as { address: number }[])[0].address = 64).toThrow();
  });
});

describe('plcReadFor', () => {
  it('finds the range that holds all the bytes', () => {
    expect(plcReadFor(7264, 8)?.name).toBe('feedHoldWords');
    expect(plcReadFor(7271, 1)?.name).toBe('feedHoldWords');
  });

  it('finds nothing for a read that crosses a range end, has no bytes, or is too long', () => {
    expect(plcReadFor(7264, 9)).toBeUndefined();
    expect(plcReadFor(7263, 2)).toBeUndefined();
    expect(plcReadFor(7264, 0)).toBeUndefined();
    expect(plcReadFor(63884, 256)).toBeUndefined();
    expect(plcReadFor(7264.5, 1)).toBeUndefined();
  });
});
