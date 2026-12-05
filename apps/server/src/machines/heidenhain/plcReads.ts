/**
 * The only PLC memory that Chatter may read (R_MB), as a table in the code.
 *
 * No address comes from the screen, the database or the network: a read must lie fully inside one range of the
 * table of the connection, or the encoder refuses it (see checkReadOnly in lsv2Protocol.ts). The connector uses
 * PLC_READS. Only the PLC recorder (apps/server/scripts) uses the wider PLC_SURVEY_READS (plcSurveyReads.ts).
 * Chatter never writes PLC memory.
 *
 * The ranges come from one recording of a Hermle TNC7 with the PLC program H366.01.04SP4
 * (plans/heidenhain-plc-connector.md). [V1] = seen in one recording only, not confirmed yet.
 */

/** The PLC memory regions, in the order that R_PR gives them */
export const PLC_REGIONS = ['marker', 'input', 'output', 'counter', 'timer', 'word', 'string'] as const;
export type PlcRegion = typeof PLC_REGIONS[number];

/** R_MB gives at most 255 bytes: the byte count is one byte */
export const MAX_PLC_READ = 255;

export interface PlcRead {
  readonly name: string;
  readonly region: PlcRegion;
  readonly address: number;
  /** The bytes of the range, 1 or more. One read is at most MAX_PLC_READ bytes. */
  readonly length: number;
}

/** A frozen list of ranges, made by plcReadTable. The encoder takes no other list. */
export type PlcReadTable = readonly PlcRead[];

/** The name of each table that plcReadTable made */
const tableNames = new WeakMap<PlcReadTable, string>();

/**
 * Make a table of PLC ranges that the encoder accepts. Call it only with ranges written in the code
 * (tools/guardrails checks where it is called).
 */
export function plcReadTable(name: string, reads: readonly PlcRead[]): PlcReadTable {
  for (const read of reads) {
    const valid = Number.isInteger(read.address) && read.address >= 0 && Number.isInteger(read.length) && read.length >= 1
      && (PLC_REGIONS as readonly string[]).includes(read.region);
    if (!valid) throw new Error(`${name}: the range "${read.name}" is not a range of PLC memory`);
  }
  const table = Object.freeze(reads.map(read => Object.freeze({ ...read })));
  tableNames.set(table, name);
  return table;
}

/** The name of a table that plcReadTable made, or undefined for any other list */
export function plcReadTableName(table: PlcReadTable): string | undefined {
  return tableNames.get(table);
}

/** Hermle H366: 200 text slots of 240 bytes from address 62204 */
const STRING_START = 62204;
const STRING_SLOT = 240;

const stringSlot = (name: string, slot: number): PlcRead => ({ name, region: 'string', address: STRING_START + slot * STRING_SLOT, length: STRING_SLOT });
const marker = (name: string, address: number): PlcRead => ({ name, region: 'marker', address, length: 1 });
const words = (name: string, address: number, length: number): PlcRead => ({ name, region: 'word', address, length });

export const PLC_READS = plcReadTable('PLC_READS', [
  // [V1] the feed alone, for example "1841"
  stringSlot('feed', 4),
  // [V1] spindle on or off, programmed speed and feed, for example " M03/M04  S 20000 Vorschub: 1841"
  stringSlot('spindle', 5),
  // [V1] the tool in the spindle, for example "Spindel:8 T-Nr.:50 Mag.:1 Platz:14"
  stringSlot('tool', 7),
  // [V1] the PLC program version, for example "H366.01.04SP4" (the text matches R_VR; the slot is from one recording)
  stringSlot('plcVersion', 8),
  // [V1] the path of the selected program
  stringSlot('program', 10),
  // [V1] the last tool call
  stringSlot('toolCall', 20),
  // [V1] the mode text, for example "Automatic"
  stringSlot('mode', 92),
  // [V1] candidate "program runs, no feed hold": 0xFF while it runs, 0x00 in a feed hold
  marker('running', 48356),
  // [V1] candidates "feed hold": 0xFF in a feed hold
  marker('feedHoldA', 53145),
  marker('feedHoldB', 53604),
  // [V1] words 7200..7207 of the word region: 0xFF in a feed hold
  words('feedHoldWords', 7264, 8),
]);

/** The range of the table that holds all the bytes from address to address + length (1 to 255), or undefined */
export function plcReadFor(address: number, length: number, table: PlcReadTable = PLC_READS): PlcRead | undefined {
  if (!Number.isInteger(address) || !Number.isInteger(length) || length < 1 || length > MAX_PLC_READ) return undefined;
  return table.find(read => address >= read.address && address + length <= read.address + read.length);
}
