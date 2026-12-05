import { describe, expect, it } from 'vitest';
import {
  gapsOf,
  parseWindow,
  placeOf,
  splitSamples,
  trackCandidates,
  trackSegments,
  windowCandidates,
  windowsBetween,
} from './diff.js';
import { HERMLE_PLC_LAYOUT } from '../../src/machines/heidenhain/testSupport.js';
import type { EventLine, RecordingIndex, SampleLine } from './recorder.js';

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
    // The margin takes samples away at both ends of a window: inside it, and next to it
    expect(splitSamples(12, [{ from: 2, to: 6 }], [{ from: 9, to: 10 }], 1)).toEqual({
      inside: [3, 4, 5],
      outside: [0, 8, 11],
    });
    expect(splitSamples(6, [{ from: 3, to: 4 }], [], 0)).toEqual({ inside: [3, 4], outside: [0, 1, 2, 5] });
  });

  it('keeps a short window out of both lists when the margin is bigger than the window', () => {
    expect(splitSamples(8, [{ from: 3, to: 4 }], [], 1)).toEqual({ inside: [], outside: [0, 1, 6, 7] });
  });

  it('keeps only the samples that the recording has', () => {
    expect(splitSamples(4, [{ from: 2, to: 9 }], [], 0)).toEqual({ inside: [2, 3], outside: [0, 1] });
  });
});

describe('late marks', () => {
  // One byte: 0xFF in the feed hold (samples 20 to 30), 0x00 else. The operator marks each event after the button.
  const samples = Array.from({ length: 50 }, (_, sample) => Buffer.from([sample >= 20 && sample <= 30 ? 0xff : 0x00]));
  const found = (events: EventLine[], margin: number) =>
    windowCandidates(samples, splitSamples(samples.length, windowsBetween(events, 'hold', 'resume', samples.length), [], margin));

  it('finds the byte when the resume mark comes 2 samples late, with a margin of 2', () => {
    const events = [event('hold', 20), event('resume', 33)];
    expect(found(events, 0)).toEqual([]);
    expect(found(events, 2)).toEqual([{ offset: 0, inside: 0xff, outside: [0x00] }]);
  });

  it('finds the byte when the hold mark comes 2 samples late, with a margin of 3', () => {
    const events = [event('hold', 22), event('resume', 31)];
    expect(found(events, 1)).toEqual([]);
    expect(found(events, 3)).toEqual([{ offset: 0, inside: 0xff, outside: [0x00] }]);
  });
});

describe('gapsOf', () => {
  it('gives the bytes of each sample file that the control did not give, from the missing list of each sample', () => {
    const lines: Pick<SampleLine, 'index' | 'missing'>[] = [
      { index: 0 },
      { index: 1, missing: [{ address: 7264, length: 255, got: 2 }, { address: 43062, length: 255, got: 0, error: 'refused' }] },
    ];
    expect(gapsOf(INDEX, lines)).toEqual([
      { sample: 1, from: offsetOf(7264) + 2, to: offsetOf(7264) + 255 },
      { sample: 1, from: offsetOf(43062), to: offsetOf(43062) + 255 },
    ]);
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

  it('finds bit 7', () => {
    const samples = [0x01, 0x83, 0x02, 0xf0, 0x7f].map(value => Buffer.from([value]));
    expect(windowCandidates(samples, { inside: [1, 3], outside: [0, 2, 4] })).toEqual([{ offset: 0, bit: 7, inside: 1, outside: [0] }]);
  });

  it('leaves out the bytes that the control did not give in a sample, and still finds the byte in the others', () => {
    const { samples, events } = syntheticRecording();
    const split = splitSamples(samples.length, windowsBetween(events, 'hold', 'resume', samples.length), [], 1);
    // Sample 25 (in a feed hold) and sample 40 lost a read: their bytes are 0xEE there
    const copy = samples.map(sample => Buffer.from(sample));
    copy[25].fill(0xee, offsetOf(48300), offsetOf(48300) + 255);
    copy[40].fill(0xee, offsetOf(53100), offsetOf(53100) + 100);
    const gaps = [{ sample: 25, from: offsetOf(48300), to: offsetOf(48300) + 255 }, { sample: 40, from: offsetOf(53100), to: offsetOf(53100) + 100 }];
    const addresses = (found: ReturnType<typeof windowCandidates>) =>
      found.filter(candidate => candidate.bit === undefined).map(candidate => placeOf(INDEX, candidate.offset)!.address);
    expect(addresses(windowCandidates(copy, split))).toEqual([7264, 7268, 53145, 53604]);
    expect(addresses(windowCandidates(copy, split, gaps))).toEqual([7264, 7268, 48356, 53145, 53604]);
    // The 0xEE of a lost read is not a value outside
    const outside = (found: ReturnType<typeof windowCandidates>) => found.find(candidate => candidate.offset === offsetOf(53145))?.outside;
    expect(outside(windowCandidates(copy, split))).toEqual([0x00, 0xee]);
    expect(outside(windowCandidates(copy, split, gaps))).toEqual([0x00]);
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
  it('makes a segment for each numeric label of the name, until the next mark, without the margin at both ends of a mark', () => {
    const events = [event('ovr 100', 10), event('ovr 0', 20), event('hold', 25), event('ovr 50', 30), event('ovr 12.5', 40)];
    expect(trackSegments(events, 'ovr', 50, 1)).toEqual([
      { label: 'ovr 100', value: 100, from: 11, to: 18 },
      { label: 'ovr 0', value: 0, from: 21, to: 23 },
      { label: 'ovr 50', value: 50, from: 31, to: 38 },
      { label: 'ovr 12.5', value: 12.5, from: 41, to: 49 },
    ]);
    expect(trackSegments(events, 'ovr', 50, 0)[0]).toEqual({ label: 'ovr 100', value: 100, from: 10, to: 19 });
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

  /** 3 segments of 5 samples: one value for each label, written by `write` in a sample of 16 bytes */
  function tracked(labels: number[], write: (bytes: Buffer, label: number) => void) {
    const segments = labels.map((value, step) => ({ label: `ovr ${value}`, value, from: step * 5, to: step * 5 + 4 }));
    const samples = Array.from({ length: labels.length * 5 }, (_, sample) => {
      const bytes = Buffer.alloc(16);
      write(bytes, labels[Math.floor(sample / 5)]);
      return bytes;
    });
    return { samples, segments };
  }

  it('finds a u16 little-endian word, and u32 words in both byte orders', () => {
    const labels = [50, 100, 120];
    const u16le = tracked(labels, (bytes, label) => bytes.writeUInt16LE(label * 100, 4));
    expect(trackCandidates(u16le.samples, u16le.segments)).toContainEqual({ offset: 4, width: 2, endian: 'LE', scale: 100, values: { 50: 5000, 100: 10000, 120: 12000 } });
    const u32be = tracked(labels, (bytes, label) => bytes.writeUInt32BE(label * 70000, 8));
    expect(trackCandidates(u32be.samples, u32be.segments)).toContainEqual({ offset: 8, width: 4, endian: 'BE', scale: 70000, values: { 50: 3500000, 100: 7000000, 120: 8400000 } });
    const u32le = tracked(labels, (bytes, label) => bytes.writeUInt32LE(label * 70000, 8));
    expect(trackCandidates(u32le.samples, u32le.segments)).toContainEqual({ offset: 8, width: 4, endian: 'LE', scale: 70000, values: { 50: 3500000, 100: 7000000, 120: 12000 * 700 } });
  });

  const scaleAt = (labels: number[], values: number[]) => {
    const { samples, segments } = tracked(labels, (bytes, label) => bytes.writeUInt16BE(values[labels.indexOf(label)], 0));
    return trackCandidates(samples, segments).find(candidate => candidate.offset === 0 && candidate.width === 2);
  };

  it('gives a scale only when each value is the label × the scale, within ±1', () => {
    expect(scaleAt([0, 50, 100], [0, 5000, 10000])?.scale).toBe(100);
    expect(scaleAt([0, 50, 100], [1, 4999, 10000])?.scale).toBe(100);
    // A value that goes up with the label, but is not in proportion: no scale
    expect(scaleAt([0, 50, 100], [0, 6000, 10000])).toMatchObject({ values: { 0: 0, 50: 6000, 100: 10000 } });
    expect(scaleAt([0, 50, 100], [0, 6000, 10000])?.scale).toBeUndefined();
    expect(scaleAt([0, 50, 100], [0, 5002, 10000])?.scale).toBeUndefined();
  });

  it('gives no scale when the label 0 does not give 0', () => {
    expect(scaleAt([0, 50, 100], [5, 5000, 10000])).toBeDefined();
    expect(scaleAt([0, 50, 100], [5, 5000, 10000])?.scale).toBeUndefined();
  });

  it('leaves out a word that crosses the end of a range of the survey', () => {
    const labels = [50, 100, 120];
    const { samples, segments } = tracked(labels, (bytes, label) => bytes.writeUInt16BE(label * 100, 7));
    const ranges = [{ offset: 0, length: 8 }, { offset: 8, length: 8 }];
    expect(trackCandidates(samples, segments)).toContainEqual(expect.objectContaining({ offset: 7, width: 2 }));
    const found = trackCandidates(samples, segments, { ranges });
    expect(found.filter(candidate => candidate.offset + candidate.width > 8 && candidate.offset < 8)).toEqual([]);
    expect(found).toContainEqual(expect.objectContaining({ offset: 7, width: 1 }));
  });

  it('leaves out the samples that miss the bytes of a word', () => {
    const labels = [50, 100, 120];
    const { samples, segments } = tracked(labels, (bytes, label) => bytes.writeUInt16BE(label * 100, 2));
    samples[6].fill(0xee, 0, 4);
    expect(trackCandidates(samples, segments).find(candidate => candidate.offset === 2 && candidate.width === 2)).toBeUndefined();
    expect(trackCandidates(samples, segments, { gaps: [{ sample: 6, from: 0, to: 4 }] }))
      .toContainEqual({ offset: 2, width: 2, endian: 'BE', scale: 100, values: { 50: 5000, 100: 10000, 120: 12000 } });
  });
});
