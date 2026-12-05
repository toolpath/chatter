import { describe, expect, it } from 'vitest';
import { readOnlyViolations, readOnlyCommandsIn } from './heidenhainReadOnly';

const rules = (text: string) => readOnlyViolations(text).map(violation => violation.rule);

describe('readOnlyViolations', () => {
  it('finds each LSV2 command that writes: every C_xx command except C_CC', () => {
    for (const command of ['C_FL', 'C_FD', 'C_DD', 'C_DM', 'C_FC', 'C_FR', 'C_MB', 'C_MC', 'C_EK', 'C_LK', 'C_DT', 'C_ST', 'C_TP', 'C_ZZ']) {
      expect(rules(`connection.request('${command}', payload, 'T_OK');`)).toEqual(['write-type LSV2 command']);
    }
  });

  it('allows C_CC, the reads, and names that only contain C_', () => {
    expect(readOnlyViolations("request('C_CC', u16(7)); request('R_MB', p); EXEC_STATE; SET_BUFFER_COMMANDS; /** C_CC */")).toEqual([]);
  });

  it('finds a command, a shell, a subsystem or a file transfer on the SSH client', () => {
    expect(rules("client.exec('rm -rf /', cb)")).toEqual(['SSH command, shell or file transfer']);
    expect(rules('client.shell(cb)')).toEqual(['SSH command, shell or file transfer']);
    expect(rules('client .sftp((e, sftp) => {})')).toContain('SSH command, shell or file transfer');
    expect(rules("client.subsys('sftp', cb)")).toContain('SSH command, shell or file transfer');
    expect(rules("sftp.writeFile('/x', data)")).toContain('SFTP');
  });

  it('finds an open with a write flag, and a file write', () => {
    expect(rules("handle = open(path, 'w')")).toEqual(['open for writing']);
    expect(rules('fs.openSync(path, "a+")')).toEqual(['open for writing']);
    expect(rules('open(path, `r+`)')).toEqual(['open for writing']);
    expect(rules("fs.writeFileSync('x', data)")).toEqual(['file write']);
    expect(rules("createWriteStream('x')")).toEqual(['file write']);
  });

  it('allows an open for reading and the LSV2 stream openers', () => {
    expect(readOnlyViolations("open(path, 'r'); openLsv2Stream(options); openSshTunnel(host, port, ssh, 1000); socket.write(telegram)")).toEqual([]);
  });

  it('gives the line of each finding', () => {
    expect(readOnlyViolations("ok\nclient.exec('ls')")).toEqual([{ line: 2, rule: 'SSH command, shell or file transfer', text: "client.exec('ls')" }]);
  });
});

describe('readOnlyCommandsIn', () => {
  it('reads the list of READ_ONLY_COMMANDS', () => {
    expect(readOnlyCommandsIn("export const READ_ONLY_COMMANDS = ['A_LG', 'R_RI'] as const;")).toEqual(['A_LG', 'R_RI']);
    expect(readOnlyCommandsIn('no list')).toEqual([]);
  });
});
