import { describe, expect, it } from 'vitest';
import type { PlcLayout } from './lsv2Protocol.js';
import { MAX_PLC_READ, PLC_READS, plcReadFor, plcReadTableName } from './plcReads.js';
import { PLC_SURVEY_READS, surveyChunks } from './plcSurveyReads.js';
import { HERMLE_PLC_LAYOUT } from './testSupport.js';

describe('PLC_SURVEY_READS', () => {
  it('holds the whole word region, the whole marker region and the text slots of PLC_READS', () => {
    expect(plcReadTableName(PLC_SURVEY_READS)).toBe('PLC_SURVEY_READS');
    expect(PLC_SURVEY_READS.slice(0, 2).map(read => [read.name, read.region, read.address, read.address + read.length])).toEqual([
      ['words', 'word', 64, 43062], ['markers', 'marker', 43062, 58062],
    ]);
    expect(PLC_SURVEY_READS.slice(2)).toEqual(PLC_READS.filter(read => read.region === 'string'));
  });

  it('holds each candidate of PLC_READS, so the recorder sees the bytes that the connector reads', () => {
    const surveyRange = { word: 'words', marker: 'markers' } as Record<string, string>;
    for (const read of PLC_READS) {
      expect(plcReadFor(read.address, read.length, PLC_SURVEY_READS)?.name, read.name).toBe(surveyRange[read.region] ?? read.name);
    }
  });

  it('cannot be changed', () => {
    expect(Object.isFrozen(PLC_SURVEY_READS)).toBe(true);
    expect(PLC_SURVEY_READS.every(read => Object.isFrozen(read))).toBe(true);
  });
});

describe('surveyChunks', () => {
  it('cuts each range into reads of at most 255 bytes, one after the other in the file', () => {
    const chunks = surveyChunks(HERMLE_PLC_LAYOUT);
    expect(chunks.every(chunk => chunk.length >= 1 && chunk.length <= MAX_PLC_READ)).toBe(true);
    expect(chunks.every(chunk => plcReadFor(chunk.address, chunk.length, PLC_SURVEY_READS)?.name === chunk.name)).toBe(true);
    let offset = 0;
    for (const chunk of chunks) {
      expect(chunk.offset).toBe(offset);
      offset += chunk.length;
    }
    // The fake TNC7 reports words 64..40064 and markers 43062..58062: 40000 + 15000 bytes, and 7 text slots of 240
    expect(offset).toBe(40000 + 15000 + 7 * 240);
    expect(chunks[0]).toEqual({ name: 'words', region: 'word', address: 64, length: 255, offset: 0 });
  });

  it('reads only inside the regions that the control reported', () => {
    const small: PlcLayout = { ...HERMLE_PLC_LAYOUT, word: { start: 1000, end: 1300 }, marker: { start: 50000, end: 70000 } };
    const chunks = surveyChunks(small);
    expect(chunks.filter(chunk => chunk.name === 'words').map(chunk => [chunk.address, chunk.length])).toEqual([[1000, 255], [1255, 45]]);
    const markers = chunks.filter(chunk => chunk.name === 'markers');
    expect(markers[0].address).toBe(50000);
    expect(markers.at(-1)!.address + markers.at(-1)!.length).toBe(58062);
  });

  it('leaves out a range when its region is missing or does not overlap it', () => {
    const noStrings: PlcLayout = { ...HERMLE_PLC_LAYOUT, string: { start: 0, end: 0 }, word: { start: 90000, end: 95000 } };
    expect(new Set(surveyChunks(noStrings).map(chunk => chunk.name))).toEqual(new Set(['markers']));
  });
});
