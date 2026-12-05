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
 *   --margin <n>             the samples next to a window that are not outside (default 1)
 *   --track <name>           find the bytes and words whose value follows the marks "<name> <number>",
 *                            for example --track ovr for the marks "ovr 100", "ovr 50"
 *   --limit <n>              show at most n lines of each list (default 40)
 */
import { parseWindow, placeOf, splitSamples, trackCandidates, trackSegments, windowCandidates, windowsBetween, type SampleWindow } from './heidenhain-plc/diff.js';
import { readRecording } from './heidenhain-plc/recorder.js';

interface Options {
  folder: string;
  between?: [string, string];
  windows: SampleWindow[];
  ignore: SampleWindow[];
  margin: number;
  track: string[];
  limit: number;
}

const USAGE = 'Usage: npx tsx scripts/heidenhain-plc-diff.ts <folder> [--between hold resume] [--window 113-130 ...] '
  + '[--ignore 34-43 ...] [--margin 1] [--track ovr ...] [--limit 40]';

function usage(message?: string): never {
  if (message) console.error(message);
  console.error(USAGE);
  process.exit(message ? 2 : 0);
}

function parseArgs(argv: string[]): Options {
  const options: Omit<Options, 'folder'> & { folder?: string } = { windows: [], ignore: [], margin: 1, track: [], limit: 40 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = (): string => argv[++i] ?? usage(`${arg} needs a value`);
    const count = (): number => {
      const n = Number(value());
      return Number.isInteger(n) && n >= 0 ? n : usage(`${arg} needs a whole number`);
    };
    const window = (): SampleWindow => {
      try {
        return parseWindow(value());
      } catch (error) {
        return usage((error as Error).message);
      }
    };
    switch (arg) {
      case '--between': options.between = [value(), value()]; break;
      case '--window': options.windows.push(window()); break;
      case '--ignore': options.ignore.push(window()); break;
      case '--margin': options.margin = count(); break;
      case '--track': options.track.push(value()); break;
      case '--limit': options.limit = count(); break;
      case '--help': case '-h': usage(); break;
      default:
        if (arg.startsWith('-') || options.folder) usage(`Unknown option ${arg}`);
        options.folder = arg;
    }
  }
  return { ...options, folder: options.folder ?? usage('Give the folder of a recording') };
}

const hex = (value: number) => `0x${value.toString(16).padStart(2, '0')}`;
const windowText = (window: SampleWindow) => (window.from === window.to ? `${window.from}` : `${window.from}-${window.to}`);

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const recording = readRecording(options.folder);
  const { index, samples, events } = recording;
  console.log(`${options.folder}: ${samples.length} samples of ${index.control}, PLC ${index.plc}, ${events.length} marks.`);

  const between = options.between ?? (options.windows.length === 0 && options.track.length === 0 ? ['hold', 'resume'] : undefined);
  const windows = [...options.windows, ...(between ? windowsBetween(events, between[0], between[1], samples.length) : [])];
  if (windows.length > 0) showWindows(options, recording, windows);
  else if (between) console.log(`No window: the recording has no mark "${between[0]}" with samples after it.`);
  for (const name of options.track) showTrack(options, recording, name);
}

function showWindows(options: Options, { index, samples }: ReturnType<typeof readRecording>, windows: SampleWindow[]): void {
  const split = splitSamples(samples.length, windows, options.ignore, options.margin);
  console.log(`\nWindows: ${windows.map(windowText).join(', ')}. ${split.inside.length} samples inside, ${split.outside.length} outside `
    + `(margin ${options.margin}${options.ignore.length > 0 ? `, ignored ${options.ignore.map(windowText).join(', ')}` : ''}).`);
  const found = windowCandidates(samples, split);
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

function showTrack(options: Options, { index, samples, events }: ReturnType<typeof readRecording>, name: string): void {
  const segments = trackSegments(events, name, samples.length, options.margin);
  console.log(`\nMarks "${name} <number>": ${segments.map(segment => `${segment.label} (${windowText(segment)})`).join(', ') || 'none'}.`);
  const found = trackCandidates(samples, segments);
  console.log(`${found.length} bytes and words follow the number:`);
  for (const candidate of found.slice(0, options.limit)) {
    const place = placeOf(index, candidate.offset)!;
    const type = candidate.width === 1 ? 'u8' : `u${candidate.width * 8} ${candidate.endian}`;
    const values = Object.entries(candidate.values).map(([label, value]) => `${label}:${value}`).join(' ');
    console.log(`  ${place.address}  ${place.region} ${place.regionOffset}  ${type}${candidate.scale ? `  x${candidate.scale}` : ''}  ${values}`);
  }
}

main();
