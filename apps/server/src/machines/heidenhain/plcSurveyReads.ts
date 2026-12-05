/**
 * The PLC memory that the read-only PLC recorder may read (apps/server/scripts/heidenhain-plc-record.ts):
 * the whole word region, the whole marker region and the text slots of PLC_READS.
 *
 * Only the recorder and the tests import this file. The connector reads only PLC_READS (tools/guardrails checks it).
 * The recorder finds which bytes follow the run state, so its table is wider. It still only reads: the encoder
 * refuses every command that is not a read, and each R_MB must lie inside a range of this table, inside the region
 * that the control reported (R_PR), and be at most 255 bytes.
 */
import type { PlcLayout } from './lsv2Protocol.js';
import { MAX_PLC_READ, PLC_READS, plcReadTable, type PlcRegion } from './plcReads.js';

/** Hermle H366: words from 64, markers from 43062 to 58062 (R_PR of 2026-12-04) */
const WORD_START = 64;
const MARKER_START = 43062;
const MARKER_END = 58062;

export const PLC_SURVEY_READS = plcReadTable('PLC_SURVEY_READS', [
  // [A] R_PR gives a count of 40000 words: 40000 bytes, or 80000 if a word is 2 bytes. The range goes to the markers;
  // surveyChunks keeps only the bytes inside the word region that the control reports.
  { name: 'words', region: 'word', address: WORD_START, length: MARKER_START - WORD_START },
  { name: 'markers', region: 'marker', address: MARKER_START, length: MARKER_END - MARKER_START },
  ...PLC_READS.filter(read => read.region === 'string'),
]);

/** One R_MB read of a survey, and where its bytes go in the file of a sample */
export interface SurveyChunk {
  /** The name of the range of PLC_SURVEY_READS */
  name: string;
  region: PlcRegion;
  address: number;
  /** 1 to 255 */
  length: number;
  /** The first byte in the file of a sample */
  offset: number;
}

/** The reads of one sample: each range of the table, cut to its region in `layout`, in reads of at most 255 bytes */
export function surveyChunks(layout: PlcLayout): SurveyChunk[] {
  const chunks: SurveyChunk[] = [];
  let offset = 0;
  for (const read of PLC_SURVEY_READS) {
    const region = layout[read.region];
    const start = Math.max(read.address, region.start);
    const end = Math.min(read.address + read.length, region.end);
    for (let address = start; address < end; address += MAX_PLC_READ) {
      const length = Math.min(MAX_PLC_READ, end - address);
      chunks.push({ name: read.name, region: read.region, address, length, offset });
      offset += length;
    }
  }
  return chunks;
}
