import { describe, expect, it } from 'vitest';
import {
  parseWindow,
  placeOf,
  splitSamples,
  trackCandidates,
  trackSegments,
  windowCandidates,
  windowsBetween,
} from './diff.js';
import { HERMLE_PLC_LAYOUT } from '../../src/machines/heidenhain/testSupport.js';
import type { EventLine, RecordingIndex } from './recorder.js';

/** The ranges of a Hermle TNC7 survey: words 64..40064, markers 43062..58062 */
const INDEX: Pick<RecordingIndex, 'ranges' | 'sampleBytes' | 'layout'> = {
  sampleBytes: 55000,
  layout: HERMLE_PLC_LAYOUT,
  ranges: [
    { name: 'words', region: 'word', address: 64, length: 40000, offset: 0 },
    { name: 'markers', region: 'marker', address: 43062, length: 15000, offset: 40000 },
  ],
};
const offsetOf = (address: number) => {
  const range = INDEX.ranges.find(item => address >= item.address && address < item.address + item.length)!;
  return range.offset + address - range.address;
};

/** A small fixed random source, so that each run gets the same samples */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x80000000;
  };
}

const event = (label: string, sample: number): EventLine => ({ time: '2026-12-04T21:00:00Z', label, sample });

/**
 * 80 samples like the recording of 2026-12-04: a program runs, with two feed holds (samples 20..30 and 50..55)
 * and a tool change (samples 64..67). 300 bytes change at random (positions, timers).
 */
function syntheticRecording() {
  const next = random(7);
  const noisy = Array.from({ length: 300 }, () => Math.floor(next() * INDEX.sampleBytes));
  const events = [event('hold', 19), event('resume', 31), event('hold', 49), event('resume', 56)];
  const inHold = (sample: number) => (sample >= 20 && sample <= 30) || (sample >= 50 && sample <= 55);
  const samples = Array.from({ length: 80 }, (_, sample) => {
    const bytes = Buffer.alloc(INDEX.sampleBytes, 0x11);
    for (const offset of noisy) bytes[offset] = Math.floor(next() * 256);
    // The samples at a mark are read while the state changes: half of the bytes are old, half new
    const hold = inHold(sample) || (sample === 19 || sample === 49);
    bytes[offsetOf(48356)] = hold ? 0x00 : 0xff;
    for (const address of [53145, 53604, 7264, 7268]) bytes[offsetOf(address)] = inHold(sample) ? 0xff : 0x00;
    // Bit 3 of word 9000 is set only in a feed hold; the other bits change at random
    bytes[offsetOf(9000)] = (Math.floor(next() * 256) & ~0x08) | (inHold(sample) ? 0x08 : 0);
    // A marker that is 0xFF in a feed hold and also in the tool change
    bytes[offsetOf(50000)] = inHold(sample) || (sample >= 64 && sample <= 67) ? 0xff : 0x00;
    return bytes;
  });
  return { samples, events };
}

describe('parseWindow', () => {
  it('reads a range of samples or one sample', () => {
    expect(parseWindow('113-130')).toEqual({ from: 113, to: 130 });
    expect(parseWindow('7')).toEqual({ from: 7, to: 7 });
  });

  it('refuses a window that is not two sample numbers in order', () => {
    for (const text of ['130-113', 'a-b', '-1', '1-', '']) expect(() => parseWindow(text), text).toThrow('window');
  });
});

describe('windowsBetween', () => {
  it('takes each start mark with the next end mark, without the samples that were read while the state changed', () => {
    const events = [event('idle', 0), event('hold', 19), event('ovr 50', 25), event('resume', 31), event('hold', 49), event('resume', 56)];
    expect(windowsBetween(events, 'hold', 'resume', 80)).toEqual([{ from: 20, to: 30 }, { from: 50, to: 55 }]);
  });

  it('ends a window with no end mark at the last sample, and leaves out an empty window', () => {
    expect(windowsBetween([event('hold', 10), event('resume', 11), event('hold', 70)], 'hold', 'resume', 80)).toEqual([{ from: 71, to: 79 }]);
  });
});

describe('splitSamples', () => {
  it('puts the samples of the windows inside, and the others outside, without the margin and the ignored samples', () => {
    expect(splitSamples(12, [{ from: 3, to: 4 }], [{ from: 9, to: 10 }], 1)).toEqual({
      inside: [3, 4],
      outside: [0, 1, 6, 7, 8, 11],
    });
    expect(splitSamples(6, [{ from: 3, to: 4 }], [], 0).outside).toEqual([0, 1, 2, 5]);
  });

  it('keeps only the samples that the recording has', () => {
    expect(splitSamples(4, [{ from: 2, to: 9 }], [], 0)).toEqual({ inside: [2, 3], outside: [0, 1] });
  });
});

describe('placeOf', () => {
  it('gives the PLC address, the region and the offset in the region of a byte of a sample file', () => {
    expect(placeOf(INDEX, offsetOf(48356))).toEqual({ address: 48356, region: 'marker', name: 'markers', regionOffset: 5294 });
    expect(placeOf(INDEX, offsetOf(7264))).toEqual({ address: 7264, region: 'word', name: 'words', regionOffset: 7200 });
    expect(placeOf(INDEX, INDEX.sampleBytes)).toBeUndefined();
  });
});

describe('windowCandidates', () => {
  it('finds the run and feed hold bytes of the 2026-12-04 recording in a synthetic recording', () => {
    const { samples, events } = syntheticRecording();
    const split = splitSamples(samples.length, windowsBetween(events, 'hold', 'resume', samples.length), [], 1);
    const found = windowCandidates(samples, split).map(candidate => ({ ...candidate, ...placeOf(INDEX, candidate.offset) }));

    expect(found.filter(candidate => candidate.bit === undefined).map(candidate => candidate.address))
      .toEqual([7264, 7268, 48356, 53145, 53604]);
    expect(found.find(candidate => candidate.address === 48356)).toMatchObject({ inside: 0x00, outside: [0xff] });
    expect(found.find(candidate => candidate.address === 53145)).toMatchObject({ inside: 0xff, outside: [0x00] });
    expect(found.filter(candidate => candidate.bit !== undefined).map(candidate => [candidate.address, candidate.bit, candidate.inside]))
      .toEqual([[9000, 3, 1]]);
  });

  it('finds a byte that is the same in a sample outside the windows only when that sample is ignored', () => {
    const { samples, events } = syntheticRecording();
    const windows = windowsBetween(events, 'hold', 'resume', samples.length);
    const addresses = (ignore: { from: number; to: number }[]) => windowCandidates(samples, splitSamples(samples.length, windows, ignore, 1))
      .filter(candidate => candidate.bit === undefined).map(candidate => placeOf(INDEX, candidate.offset)!.address);
    expect(addresses([])).not.toContain(50000);
    expect(addresses([{ from: 64, to: 67 }])).toContain(50000);
  });

  it('finds the mixed samples at a mark only with no margin, as a miss: the margin is needed', () => {
    const { samples, events } = syntheticRecording();
    const split = splitSamples(samples.length, windowsBetween(events, 'hold', 'resume', samples.length), [], 0);
    const addresses = windowCandidates(samples, split).map(candidate => placeOf(INDEX, candidate.offset)!.address);
    expect(addresses).not.toContain(48356);
    expect(addresses).toContain(53145);
  });

  it('finds nothing with no sample inside or none outside', () => {
    const { samples } = syntheticRecording();
    expect(windowCandidates(samples, { inside: [], outside: [1, 2] })).toEqual([]);
    expect(windowCandidates(samples, { inside: [1, 2], outside: [] })).toEqual([]);
  });

  it('takes a byte only when it is the same in each window', () => {
    // 0x11 and 0x21 differ, but bit 0 is set in both windows and in no sample outside
    const samples = [0, 0x11, 0, 0x21, 0].map(value => Buffer.from([value]));
    expect(windowCandidates(samples, { inside: [1, 3], outside: [0, 2, 4] })).toEqual([
      { offset: 0, bit: 0, inside: 1, outside: [0] },
    ]);
  });
});

describe('trackSegments', () => {
  it('makes a segment for each numeric label of the name, until the next mark', () => {
    const events = [event('ovr 100', 10), event('ovr 0', 20), event('hold', 25), event('ovr 50', 30), event('ovr 12.5', 40)];
    expect(trackSegments(events, 'ovr', 50, 1)).toEqual([
      { label: 'ovr 100', value: 100, from: 11, to: 19 },
      { label: 'ovr 0', value: 0, from: 21, to: 24 },
      { label: 'ovr 50', value: 50, from: 31, to: 39 },
      { label: 'ovr 12.5', value: 12.5, from: 41, to: 49 },
    ]);
  });

  it('leaves out other labels, a label with no number, and an empty segment', () => {
    expect(trackSegments([event('ovr', 1), event('sovr 50', 5), event('ovr 10', 9), event('x', 10)], 'ovr', 20, 1)).toEqual([]);
  });
});

describe('trackCandidates', () => {
  /** Feed override 100 -> 0 -> 50 -> 120 -> 100, 10 samples each, in a u16 big-endian word in 0.01 % at address 1064 */
  function overrideRecording() {
    const next = random(11);
    const labels = [100, 0, 50, 120, 100];
    const events = labels.map((value, step) => event(`ovr ${value}`, 5 + step * 10));
    const samples = Array.from({ length: 60 }, (_, sample) => {
      const bytes = Buffer.alloc(2000, 0x22);
      for (let offset = 1500; offset < 1600; offset++) bytes[offset] = Math.floor(next() * 256);
      const step = Math.min(labels.length - 1, Math.max(0, Math.floor((sample - 5) / 10)));
      bytes.writeUInt16BE(labels[step] * 100, 1000);
      // A byte that only counts up: it changes, but it does not follow the label
      bytes[1200] = sample;
      return bytes;
    });
    return { samples, segments: trackSegments(events, 'ovr', samples.length, 1) };
  }

  it('finds the word whose value follows the label, and its scale', () => {
    const { samples, segments } = overrideRecording();
    const found = trackCandidates(samples, segments);
    expect(found[0]).toEqual({ offset: 1000, width: 2, endian: 'BE', scale: 100, values: { 0: 0, 50: 5000, 100: 10000, 120: 12000 } });
    expect(found.map(candidate => candidate.offset)).not.toContain(1200);
    expect(found.every(candidate => candidate.offset < 1500 - 3 || candidate.offset >= 1600)).toBe(true);
  });

  it('finds nothing with fewer than two label values', () => {
    const { samples } = overrideRecording();
    expect(trackCandidates(samples, [{ label: 'ovr 100', value: 100, from: 6, to: 14 }])).toEqual([]);
  });
});
