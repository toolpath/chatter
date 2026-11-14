/**
 * What the HEIDENHAIN program status means in the words the rest of Chatter uses.
 *
 * The control reports a program status (R_RI 26) separately from the execution mode (R_RI 23),
 * including FINISHED (regular end, M2/M30) and CANCELLED (internal stop).
 */

/** The program status in MTConnect execution words: ACTIVE means a program runs */
const EXECUTION_OF_STATUS: Record<string, string> = {
  STARTED: 'ACTIVE',
  /** NC stop, M0, or waiting in single block */
  STOPPED: 'FEED_HOLD',
  INTERRUPTED: 'INTERRUPTED',
  /** The program stopped with an error. The alarm says so. */
  ERROR: 'STOPPED',
  /** The error is gone, but the program has not started again */
  ERROR_CLEARED: 'INTERRUPTED',
  FINISHED: 'READY',
  CANCELLED: 'READY',
  IDLE: 'READY',
};

export function executionOf(programStatus: string | undefined): string | undefined {
  if (programStatus === undefined) return undefined;
  return EXECUTION_OF_STATUS[programStatus] ?? programStatus;
}

/**
 * True when the program ended normally between two polls: FINISHED, or STARTED followed by IDLE.
 * FINISHED can be shorter than one poll when the next program is selected at once (robot cells),
 * while a real abort always shows as CANCELLED.
 */
export function programFinished(previous: string | undefined, current: string): boolean {
  if (previous === undefined) return false;
  if (current === 'FINISHED') return previous !== 'FINISHED';
  return current === 'IDLE' && previous === 'STARTED';
}
