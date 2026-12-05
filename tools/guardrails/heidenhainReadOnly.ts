// Finds code in the HEIDENHAIN connector that could write to the control or its PLC (AGENTS.md, Guardrails).
// The LSV2 encoder already refuses each command that is not in READ_ONLY_COMMANDS. This check keeps write-type
// commands, SSH commands, file transfers and file writes out of the source, so no one adds them by mistake.

export interface ReadOnlyViolation {
  line: number;
  rule: string;
  text: string;
}

const RULES: { rule: string; pattern: RegExp }[] = [
  // Every LSV2 C_xx command changes the control (send or delete a file, set a parameter, the clock or PLC memory,
  // press a key, lock the keyboard), except C_CC, and the encoder lets C_CC set only the telegram size.
  { rule: 'write-type LSV2 command', pattern: /\bC_(?!CC\b)[A-Z]{2}\b/ },
  // The SSH tunnel only forwards the LSV2 port (forwardOut). It runs no command and transfers no file.
  // This also forbids RegExp .exec( in the folder: use String .match( there.
  { rule: 'SSH command, shell or file transfer', pattern: /\.\s*(exec|shell|sftp|subsys)\s*\(/ },
  { rule: 'SFTP', pattern: /\bsftp\s*\./i },
  // open(path, 'w'), openSync(path, 'a+'), open(path, 'r+') and the like
  { rule: 'open for writing', pattern: /\bopen(Sync)?\s*\([^)]*,\s*['"`][^'"`]*[wa+][^'"`]*['"`]/ },
  { rule: 'file write', pattern: /\b(writeFile|appendFile|createWriteStream)\w*\s*\(/ },
];

/** The lines of the text that could write to the control, its PLC or a file */
export function readOnlyViolations(text: string): ReadOnlyViolation[] {
  return text.split('\n').flatMap((line, index) =>
    RULES.filter(({ pattern }) => pattern.test(line)).map(({ rule }) => ({ line: index + 1, rule, text: line.trim() })),
  );
}

/** The commands in "READ_ONLY_COMMANDS = [...]" of lsv2Protocol.ts */
export function readOnlyCommandsIn(text: string): string[] {
  const list = /READ_ONLY_COMMANDS\s*=\s*\[([^\]]*)\]/.exec(text)?.[1] ?? '';
  return [...list.matchAll(/'([^']*)'/g)].map(match => match[1]);
}
