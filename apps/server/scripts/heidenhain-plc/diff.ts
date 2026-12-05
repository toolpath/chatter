/**
 * Analysis of a PLC recording (recorder.ts). Pure functions: the CLI (heidenhain-plc-diff.ts) reads the folder.
 *
 * - windowCandidates: the bytes and bits that have one value in every marked window (for example each feed hold),
 *   and a different value in every sample outside the windows.
 * - trackCandidates: the bytes and words whose value follows a numeric label (for example "ovr 50").
 *
 * A sample that was read while the state changed holds old and new bytes. So a window starts after the sample of
 * its start mark and ends before the sample of its end mark. The operator marks an event after the button press, by
 * the reaction time. So `margin` samples at each end of a window are not inside, and `margin` samples next to a
 * window are not outside. The segments of a track also lose `margin` samples at each end.
 *
 * A byte that the control did not give in a sample (the `missing` list of the sample line, see gapsOf) does not
 * count in that sample.
 */
import type { PlcRegion } from '../../src/machines/heidenhain/plcReads.js';
import type { EventLine, RecordingIndex, RecordingRange, SampleLine } from './recorder.js';

/** The samples from `from` to `to`, both included */
export interface SampleWindow {
  from: number;
  to: number;
}

/** "113-130", or "113" for one sample */
export function parseWindow(text: string): SampleWindow {
  const match = /^(\d+)(?:-(\d+))?$/.exec(text.trim());
  const from = match ? Number(match[1]) : NaN;
  const to = match ? Number(match[2] ?? match[1]) : NaN;
  if (!match || to < from) throw new Error(`"${text}" is not a window of samples, for example 113-130`);
  return { from, to };
}

/** Each start mark with the next end mark after it. A start mark with no end mark goes to the last sample. */
export function windowsBetween(events: EventLine[], start: string, end: string, sampleCount: number): SampleWindow[] {
  const windows: SampleWindow[] = [];
  events.forEach((event, position) => {
    if (event.label !== start) return;
    const ending = events.slice(position + 1).find(item => item.label === end);
    const window = { from: event.sample + 1, to: ending ? ending.sample - 1 : sampleCount - 1 };
    if (window.to >= window.from) windows.push(window);
  });
  return windows;
}

export interface SampleSplit {
  inside: number[];
  outside: number[];
}

const within = (sample: number, window: SampleWindow, margin = 0) => sample >= window.from - margin && sample <= window.to + margin;

/**
 * The samples in the windows, and the others. Not inside: the `margin` samples at each end of a window. Not outside:
 * the ignored samples and the `margin` samples next to a window.
 */
export function splitSamples(sampleCount: number, windows: SampleWindow[], ignore: SampleWindow[], margin: number): SampleSplit {
  const split: SampleSplit = { inside: [], outside: [] };
  const cores = windows.map(window => ({ from: window.from + margin, to: window.to - margin }));
  for (let sample = 0; sample < sampleCount; sample++) {
    if (cores.some(window => within(sample, window))) split.inside.push(sample);
    else if (!windows.some(window => within(sample, window, margin)) && !ignore.some(window => within(sample, window))) split.outside.push(sample);
  }
  return split;
}

/** The bytes of a sample file, from `from` to `to` (not included), that the control did not give in that sample */
export interface Gap {
  sample: number;
  from: number;
  to: number;
}

/** The gaps of the samples, from the `missing` list of each sample line */
export function gapsOf(index: Pick<RecordingIndex, 'ranges'>, lines: Pick<SampleLine, 'index' | 'missing'>[]): Gap[] {
  const gaps: Gap[] = [];
  for (const line of lines) {
    for (const missing of line.missing ?? []) {
      const range = index.ranges.find(item => missing.address >= item.address && missing.address < item.address + item.length);
      if (!range) continue;
      const from = range.offset + missing.address + missing.got - range.address;
      gaps.push({ sample: line.index, from, to: from + missing.length - missing.got });
    }
  }
  return gaps;
}

/** The samples that miss a byte from `offset` to `offset + width` */
function samplesWithGap(gaps: Gap[], offset: number, width: number): Set<number> {
  return new Set(gaps.filter(gap => gap.from < offset + width && gap.to > offset).map(gap => gap.sample));
}

/** The split without the samples that miss the byte at `offset` */
function splitAt(split: SampleSplit, gaps: Gap[], offset: number): SampleSplit {
  if (gaps.length === 0) return split;
  const skip = samplesWithGap(gaps, offset, 1);
  if (skip.size === 0) return split;
  return { inside: split.inside.filter(sample => !skip.has(sample)), outside: split.outside.filter(sample => !skip.has(sample)) };
}

export interface Place {
  address: number;
  region: PlcRegion;
  /** The name of the range of the survey */
  name: string;
  /** The byte in the region, for example marker 5294 */
  regionOffset: number;
}

/** Where a byte of a sample file comes from */
export function placeOf(index: Pick<RecordingIndex, 'ranges' | 'layout'>, offset: number): Place | undefined {
  const range = index.ranges.find(item => offset >= item.offset && offset < item.offset + item.length);
  if (!range) return undefined;
  const address = range.address + offset - range.offset;
  return { address, region: range.region, name: range.name, regionOffset: address - index.layout[range.region].start };
}

export interface WindowCandidate {
  /** The byte in the sample file */
  offset: number;
  /** For a bit candidate: the bit, 0 to 7. A byte candidate has no bit. */
  bit?: number;
  /** The value in each window */
  inside: number;
  /** The values outside, sorted (at most 8) */
  outside: number[];
}

/** The one value of all the samples, or undefined */
function sameValue(values: number[]): number | undefined {
  return values.length > 0 && values.every(value => value === values[0]) ? values[0] : undefined;
}

function candidate(inside: number[], outside: number[]): { inside: number; outside: number[] } | undefined {
  const value = sameValue(inside);
  if (value === undefined || outside.length === 0 || outside.includes(value)) return undefined;
  return { inside: value, outside: [...new Set(outside)].sort((a, b) => a - b).slice(0, 8) };
}

/**
 * The bytes with one value in all the samples inside and another value in each sample outside, then the bits of
 * the other bytes that do the same, in the order of the file.
 */
export function windowCandidates(samples: Buffer[], split: SampleSplit, gaps: Gap[] = []): WindowCandidate[] {
  const found: WindowCandidate[] = [];
  if (samples.length === 0) return found;
  const length = samples[0].length;
  for (let offset = 0; offset < length; offset++) {
    const here = splitAt(split, gaps, offset);
    if (here.inside.length === 0 || here.outside.length === 0) continue;
    const first = samples[here.inside[0]][offset];
    if (here.inside.some(sample => samples[sample][offset] !== first)) {
      found.push(...bitCandidates(samples, here, offset));
      continue;
    }
    // A byte with one value inside: when a sample outside has that value too, no bit of it can differ outside
    const byte = candidate([first], here.outside.map(sample => samples[sample][offset]));
    if (byte) found.push({ offset, ...byte });
  }
  return found;
}

function bitCandidates(samples: Buffer[], split: SampleSplit, offset: number): WindowCandidate[] {
  const found: WindowCandidate[] = [];
  for (let bit = 0; bit < 8; bit++) {
    const bitOf = (sample: number) => (samples[sample][offset] >> bit) & 1;
    const match = candidate(split.inside.map(bitOf), split.outside.map(bitOf));
    if (match) found.push({ offset, bit, ...match });
  }
  return found;
}

/** The samples after a mark like "ovr 50", until the next mark */
export interface TrackSegment extends SampleWindow {
  label: string;
  value: number;
}

/**
 * The segments of the marks "<name> <number>". Each one ends before the sample of the next mark of any label.
 * `margin` samples at each end are not in the segment.
 */
export function trackSegments(events: EventLine[], name: string, sampleCount: number, margin: number): TrackSegment[] {
  const segments: TrackSegment[] = [];
  events.forEach((event, position) => {
    const match = /^(\S+)\s+(-?\d+(?:\.\d+)?)$/.exec(event.label);
    if (!match || match[1] !== name) return;
    const next = events[position + 1];
    const end = next ? next.sample - 1 - margin : sampleCount - 1;
    const segment = { label: event.label, value: Number(match[2]), from: event.sample + margin, to: end };
    if (segment.to >= segment.from) segments.push(segment);
  });
  return segments;
}

export interface TrackCandidate {
  offset: number;
  /** Bytes: 1, 2 or 4, unsigned */
  width: 1 | 2 | 4;
  /** The byte order of a word */
  endian?: 'BE' | 'LE';
  /** value = label × scale for each label, when that is true */
  scale?: number;
  /** The value for each label value */
  values: Record<number, number>;
}

const ENCODINGS = [
  { width: 4, endian: 'BE', read: (bytes: Buffer, offset: number) => bytes.readUInt32BE(offset) },
  { width: 4, endian: 'LE', read: (bytes: Buffer, offset: number) => bytes.readUInt32LE(offset) },
  { width: 2, endian: 'BE', read: (bytes: Buffer, offset: number) => bytes.readUInt16BE(offset) },
  { width: 2, endian: 'LE', read: (bytes: Buffer, offset: number) => bytes.readUInt16LE(offset) },
  { width: 1, endian: undefined, read: (bytes: Buffer, offset: number) => bytes[offset] },
] as const;

/**
 * The value of each label value, when the value is the same in each sample of each segment with that label value.
 * The samples in `skip` do not count.
 */
function valuesByLabel(samples: Buffer[], segments: TrackSegment[], read: (bytes: Buffer) => number, skip: Set<number>): Map<number, number> | undefined {
  const values = new Map<number, number>();
  for (const segment of segments) {
    for (let sample = segment.from; sample <= segment.to && sample < samples.length; sample++) {
      if (skip.has(sample)) continue;
      const value = read(samples[sample]);
      const known = values.get(segment.value);
      if (known !== undefined && known !== value) return undefined;
      values.set(segment.value, value);
    }
  }
  return values;
}

/** True when the values go up (or down) with the labels, with no two the same */
function follows(values: Map<number, number>): boolean {
  const ordered = [...values].sort(([a], [b]) => a - b).map(([, value]) => value);
  const up = ordered.every((value, position) => position === 0 || value > ordered[position - 1]);
  const down = ordered.every((value, position) => position === 0 || value < ordered[position - 1]);
  return ordered.length >= 2 && (up || down);
}

/** A value may differ from label × scale by this much: the control rounds the value */
export const SCALE_TOLERANCE = 1;

/** The scale from the biggest label, when each value is label × scale within SCALE_TOLERANCE (so label 0 gives 0) */
function scaleOf(values: Map<number, number>): number | undefined {
  const [label, value] = [...values].reduce((biggest, item) => (Math.abs(item[0]) > Math.abs(biggest[0]) ? item : biggest));
  if (label === 0) return undefined;
  const scale = value / label;
  return scale > 0 && [...values].every(([other, known]) => Math.abs(known - other * scale) <= SCALE_TOLERANCE) ? scale : undefined;
}

export interface TrackOptions {
  /** The bytes that the control did not give, by sample (gapsOf) */
  gaps?: Gap[];
  /** The ranges of the survey (index.ranges): a word does not cross the end of a range */
  ranges?: Pick<RecordingRange, 'offset' | 'length'>[];
}

/** True when the bytes from `offset` to `offset + width` are in one range */
function inOneRange(ranges: TrackOptions['ranges'], offset: number, width: number): boolean {
  if (!ranges) return true;
  return ranges.some(range => offset >= range.offset && offset + width <= range.offset + range.length);
}

/** The candidate of one encoding at one offset, or undefined */
function trackedAt(
  samples: Buffer[],
  segments: TrackSegment[],
  offset: number,
  encoding: (typeof ENCODINGS)[number],
  skip: Set<number>,
): TrackCandidate | undefined {
  const values = valuesByLabel(samples, segments, bytes => encoding.read(bytes, offset), skip);
  if (!values || !follows(values)) return undefined;
  const scale = scaleOf(values);
  return {
    offset,
    width: encoding.width,
    ...(encoding.endian ? { endian: encoding.endian } : {}),
    ...(scale !== undefined ? { scale } : {}),
    values: Object.fromEntries(values),
  };
}

/**
 * The bytes and words (u8, u16 and u32, both byte orders) that have one value in each segment, and whose values
 * go up or down with the label values. The ones with a scale (value = label × scale) come first.
 */
export function trackCandidates(samples: Buffer[], segments: TrackSegment[], { gaps = [], ranges }: TrackOptions = {}): TrackCandidate[] {
  if (samples.length === 0 || new Set(segments.map(segment => segment.value)).size < 2) return [];
  const found: TrackCandidate[] = [];
  const length = samples[0].length;
  for (let offset = 0; offset < length; offset++) {
    for (const encoding of ENCODINGS) {
      if (offset + encoding.width > length || !inOneRange(ranges, offset, encoding.width)) continue;
      const tracked = trackedAt(samples, segments, offset, encoding, samplesWithGap(gaps, offset, encoding.width));
      if (tracked) found.push(tracked);
    }
  }
  return found.sort((a, b) => Number(b.scale !== undefined) - Number(a.scale !== undefined) || a.offset - b.offset);
}
