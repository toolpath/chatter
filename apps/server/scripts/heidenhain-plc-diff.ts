/**
 * Find the PLC bytes that follow the events of a recording (heidenhain-plc-record.ts). It reads only the folder.
 * See docs/develop/heidenhain-plc-recorder.md.
 *
 * Run it from apps/server:
 *   npx tsx scripts/heidenhain-plc-diff.ts <folder> [options]
 *
 * Options:
 *   --between <start> <end>  the windows go from each mark <start> to the next mark <end> (default: hold resume)
 *   --window <a-b>           a window of samples, for example 113-130. Repeat for more. Replaces --between.
 *   --ignore <a-b>           samples that are not outside, for example a tool change. Repeat for more.
 *   --margin <n>             the samples at each end of a window that are not inside, and the samples next to
 *                            a window that are not outside (default 1). Give more when the marks come late.
 *   --track <name>           find the bytes and words whose value follows the marks "<name> <number>",
 *                            for example --track ovr for the marks "ovr 100", "ovr 50"
 *   --limit <n>              show at most n lines of each list (default 40)
 */
import { argsOrExit, DIFF_USAGE, parseDiffArgs, type DiffArgs } from './heidenhain-plc/args.js';
import { gapsOf, placeOf, splitSamples, trackCandidates, trackSegments, windowCandidates, windowsBetween, type SampleWindow } from './heidenhain-plc/diff.js';
import { readRecording } from './heidenhain-plc/recorder.js';

type Options = DiffArgs;

const hex = (value: number) => `0x${value.toString(16).padStart(2, '0')}`;
const windowText = (window: SampleWindow) => (window.from === window.to ? `${window.from}` : `${window.from}-${window.to}`);

function main(): void {
  const options = argsOrExit(() => parseDiffArgs(process.argv.slice(2)), DIFF_USAGE);
  const recording = readRecording(options.folder);
  const { index, samples, events } = recording;
  recording.warnings.forEach(warning => console.warn(warning));
  console.log(`${options.folder}: ${samples.length} samples of ${index.control}, PLC ${index.plc}, ${events.length} marks.`);

  const between = options.between ?? (options.windows.length === 0 && options.track.length === 0 ? ['hold', 'resume'] : undefined);
  const windows = [...options.windows, ...(between ? windowsBetween(events, between[0], between[1], samples.length) : [])];
  if (windows.length > 0) showWindows(options, recording, windows);
  else if (between) console.log(`No window: the recording has no mark "${between[0]}" with samples after it.`);
  for (const name of options.track) showTrack(options, recording, name);
}

function showWindows(options: Options, { index, samples, lines }: ReturnType<typeof readRecording>, windows: SampleWindow[]): void {
  const split = splitSamples(samples.length, windows, options.ignore, options.margin);
  console.log(`\nWindows: ${windows.map(windowText).join(', ')}. ${split.inside.length} samples inside, ${split.outside.length} outside `
    + `(margin ${options.margin}${options.ignore.length > 0 ? `, ignored ${options.ignore.map(windowText).join(', ')}` : ''}).`);
  const found = windowCandidates(samples, split, gapsOf(index, lines));
  const bytes = found.filter(candidate => candidate.bit === undefined);
  const bits = found.filter(candidate => candidate.bit !== undefined);
  console.log(`\n${bytes.length} bytes have one value in each window and another value in each sample outside:`);
  for (const candidate of bytes.slice(0, options.limit)) {
    const place = placeOf(index, candidate.offset)!;
    console.log(`  ${place.address}  ${place.region} ${place.regionOffset}  inside ${hex(candidate.inside)}  outside ${candidate.outside.map(hex).join(' ')}`);
  }
  console.log(`\n${bits.length} bits of other bytes do the same:`);
  for (const candidate of bits.slice(0, options.limit)) {
    const place = placeOf(index, candidate.offset)!;
    console.log(`  ${place.address} bit ${candidate.bit}  ${place.region} ${place.regionOffset}  inside ${candidate.inside}`);
  }
}

function showTrack(options: Options, { index, samples, events, lines }: ReturnType<typeof readRecording>, name: string): void {
  const segments = trackSegments(events, name, samples.length, options.margin);
  console.log(`\nMarks "${name} <number>": ${segments.map(segment => `${segment.label} (${windowText(segment)})`).join(', ') || 'none'}.`);
  const found = trackCandidates(samples, segments, { gaps: gapsOf(index, lines), ranges: index.ranges });
  console.log(`${found.length} bytes and words follow the number:`);
  for (const candidate of found.slice(0, options.limit)) {
    const place = placeOf(index, candidate.offset)!;
    const type = candidate.width === 1 ? 'u8' : `u${candidate.width * 8} ${candidate.endian}`;
    const values = Object.entries(candidate.values).map(([label, value]) => `${label}:${value}`).join(' ');
    console.log(`  ${place.address}  ${place.region} ${place.regionOffset}  ${type}${candidate.scale ? `  x${candidate.scale}` : ''}  ${values}`);
  }
}

main();
