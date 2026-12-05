import { describe, expect, it } from 'vitest';
import {
  constantIn,
  isConnectorSource,
  loginNamesIn,
  readOnlyCommandsIn,
  isRecorderSource,
  readOnlyViolations,
  recorderViolations,
  SSH_CLIENT_METHODS,
} from './heidenhainReadOnly';

const rules = (text: string, file = 'lsv2Client.ts') => readOnlyViolations(file, text).map(violation => violation.rule);

/** A small transport like lsv2Transport.ts: the check must let it through */
const TRANSPORT = `
import net from 'net';
import ssh2 from 'ssh2';
import type { ConnectConfig } from 'ssh2';
const { Client, utils } = ssh2;
export function open(config: ConnectConfig) {
  utils.parseKey('key');
  net.createConnection({ host: 'x', port: 19000 });
  const client = new Client();
  client.on('ready', () => client.forwardOut('127.0.0.1', 0, '127.0.0.1', 19000, (error, channel) => channel.destroy()));
  client.connect(config);
  client.end();
  client.destroy();
}
`;
const inTransport = (code: string, methods = SSH_CLIENT_METHODS) =>
  readOnlyViolations('lsv2Transport.ts', TRANSPORT.replace('  client.destroy();', `  client.destroy();\n  ${code}`), methods)
    .map(violation => violation.rule);

/** The one write of lsv2Client.ts: a telegram of encodeRequest */
const CONNECTION = `
import { encodeRequest } from './lsv2Protocol.js';
class Connection {
  send(command: string, payload: Buffer) {
    const telegram = encodeRequest(command, payload);
    return new Promise(() => {
      socket.write(telegram);
    });
  }
}
`;

describe('readOnlyViolations', () => {
  describe('LSV2 commands', () => {
    it('finds each LSV2 command that writes: every C_xx command except C_CC', () => {
      for (const command of ['C_FL', 'C_FD', 'C_DD', 'C_DM', 'C_FC', 'C_FR', 'C_MB', 'C_MC', 'C_EK', 'C_LK', 'C_DT', 'C_ST', 'C_TP', 'C_ZZ']) {
        expect(rules(`connection.request('${command}', payload, 'T_OK');`)).toEqual(['write-type LSV2 command']);
      }
    });

    it('finds a write-type command in a template text and as a name', () => {
      expect(rules('request(`${prefix}C_FL`)')).toEqual(['write-type LSV2 command']);
      expect(rules('const C_FL = 1;')).toEqual(['write-type LSV2 command']);
    });

    it('allows C_CC, the reads, names that only contain C_, and a command in a comment', () => {
      expect(rules("request('C_CC', u16(7)); request('R_MB', p); EXEC_STATE; SET_BUFFER_COMMANDS; /** C_CC */ // C_FL sends a file")).toEqual([]);
    });
  });

  describe('imports', () => {
    it('finds each import of fs, child_process and the other modules that write files or start processes', () => {
      for (const module of ['fs', 'node:fs', 'fs/promises', 'node:fs/promises', 'child_process', 'node:child_process', 'http', 'node:module']) {
        const name = module.replace(/^node:/, '');
        expect(rules(`import x from '${module}';`, 'lsv2Transport.ts')).toEqual([`import of ${name}`]);
        expect(rules(`import { writeFile } from '${module}';`, 'testSupport.ts')).toEqual([`import of ${name}`]);
      }
    });

    it('finds an import in each form: require, import(), import =, and export from', () => {
      expect(rules("const fs = require('fs');")).toEqual(['import of fs']);
      expect(rules("const fs = await import('node:fs');")).toEqual(['import of fs']);
      expect(rules("import fs = require('fs');")).toEqual(['import of fs']);
      expect(rules("export { writeFile } from 'fs';")).toEqual(['import of fs']);
      expect(rules('const fs = await import(name); require(name)')).toEqual(['import with a computed name', 'import with a computed name']);
    });

    it('allows net only in the transport and in the fake controls', () => {
      expect(rules("import net from 'net';", 'lsv2Transport.ts')).toEqual([]);
      expect(rules("import net from 'node:net';", 'testSupport.ts')).toEqual([]);
      expect(rules("import net from 'net';")).toEqual(['import of net outside lsv2Transport.ts and testSupport.ts']);
      expect(rules("import { Socket } from 'node:net';", 'lsv2PlcReader.ts')).toEqual(['import of net outside lsv2Transport.ts and testSupport.ts']);
    });

    it('allows ssh2 only in the transport and in the fake controls', () => {
      expect(rules("import ssh2 from 'ssh2';")).toEqual(['import of ssh2 outside lsv2Transport.ts and testSupport.ts']);
      expect(rules("const ssh2 = require('ssh2');", 'lsv2Transport.ts')).toEqual(['ssh2 not through an import']);
    });

    it('finds an import of the fake controls in a source file of Chatter', () => {
      expect(rules("import { encodeAnswer } from './testSupport.js';", 'lsv2PlcReader.ts'))
        .toEqual(['import of testSupport', 'encodeAnswer outside testSupport.ts']);
      expect(rules("import { tnc640 } from './testSupport';")).toEqual(['import of testSupport']);
    });

    it('allows the imports of the connector and the type imports', () => {
      expect(rules("import { encodeRequest } from './lsv2Protocol.js'; import type { Duplex } from 'stream'; import { createHash } from 'crypto';")).toEqual([]);
      expect(rules("import type { Stats } from 'fs';")).toEqual([]);
    });
  });

  describe('the SSH client', () => {
    it('allows the transport: connect, forwardOut, on, end and destroy', () => {
      expect(inTransport('')).toEqual([]);
    });

    it('finds a command, a shell, a subsystem or a file transfer on the SSH client', () => {
      expect(inTransport("client.exec('rm -rf /', cb);")).toEqual(['SSH client: exec() is not allowed']);
      expect(inTransport('client.shell(cb);')).toEqual(['SSH client: shell() is not allowed']);
      expect(inTransport('client.sftp((error, sftp) => sftp.writeFile(x));')).toEqual(['SSH client: sftp() is not allowed']);
      expect(inTransport("client.subsys('sftp', cb);")).toEqual(['SSH client: subsys() is not allowed']);
      expect(inTransport('client.forwardIn(host, 22, cb);')).toEqual(['SSH client: forwardIn() is not allowed']);
    });

    it('finds a use of the client that the check cannot follow', () => {
      expect(inTransport("client['exec']('ls');")).toEqual(['SSH client: only calls of connect, forwardOut, on, end, destroy']);
      expect(inTransport('const other = client;')).toEqual(['SSH client: only calls of connect, forwardOut, on, end, destroy']);
      expect(inTransport('run(client);')).toEqual(['SSH client: only calls of connect, forwardOut, on, end, destroy']);
      expect(inTransport('const callback = client.exec;')).toEqual(['SSH client: only calls of connect, forwardOut, on, end, destroy']);
      expect(inTransport('this.client = new Client();')).toEqual(['SSH client: only const client = new Client()']);
      expect(inTransport('let second = new Client();')).toEqual(['SSH client: only const client = new Client()']);
      expect(inTransport('const make = Client;')).toEqual(['SSH client: only const client = new Client()']);
    });

    it('finds a second client, and checks it as well', () => {
      expect(inTransport("const second = new Client(); second.exec('ls');")).toEqual(['SSH client: exec() is not allowed']);
    });

    it('finds an ssh2 export that the file may not use, or that the check cannot follow', () => {
      expect(inTransport('const { Server } = ssh2;')).toEqual(['ssh2 Server outside the files that may use it']);
      expect(inTransport('new ssh2.Client();')).toEqual(['ssh2.Client: take it with const { ... } = ssh2']);
      expect(inTransport('keep(ssh2);')).toEqual(['ssh2 used as a value']);
      expect(rules("import ssh2 from 'ssh2'; const { Client } = ssh2;", 'testSupport.ts')).toEqual(['ssh2 Client outside the files that may use it']);
      expect(rules("import { Client as C } from 'ssh2'; const c = new C(); c.exec('ls');", 'lsv2Transport.ts'))
        .toEqual(['SSH client: exec() is not allowed']);
    });

    it('allows the SSH server and the key tools in the fake controls', () => {
      expect(rules("import ssh2 from 'ssh2'; import type { Connection } from 'ssh2'; const { Server, utils } = ssh2; new Server({}, c => c.end());", 'testSupport.ts')).toEqual([]);
    });

    describe('a read-only SFTP session, if it is added to the list later', () => {
      const withSftp = { ...SSH_CLIENT_METHODS, sftp: ['stat', 'open', 'read', 'close'] };
      const sftp = (code: string) => inTransport(`client.sftp((error, sftp) => { ${code} });`, withSftp);

      it('allows stat, open with the flag r, read and close', () => {
        expect(sftp("sftp.stat(path, cb); sftp.open(path, 'r', cb); sftp.read(handle, buffer, 0, 1, 0, cb); sftp.close(handle, cb);")).toEqual([]);
      });

      it('finds an open for writing, and every other SFTP method', () => {
        expect(sftp("sftp.open(path, 'w', cb);")).toEqual(["open() only with the flag 'r'"]);
        expect(sftp("sftp.open(path, 'r+', cb);")).toEqual(["open() only with the flag 'r'"]);
        expect(sftp('sftp.open(path, flags, cb);')).toEqual(["open() only with the flag 'r'"]);
        expect(sftp('sftp.writeFile(path, data, cb);')).toEqual(['SSH client sftp: writeFile() is not allowed']);
        expect(sftp('sftp.createWriteStream(path);')).toEqual(['SSH client sftp: createWriteStream() is not allowed']);
        expect(sftp('sftp.unlink(path, cb);')).toEqual(['SSH client sftp: unlink() is not allowed']);
        expect(sftp('keep(sftp);')).toEqual(['SSH client sftp: only calls of stat, open, read, close']);
      });

      it('finds an SFTP session that the check cannot follow', () => {
        expect(inTransport('client.sftp(callback);', withSftp)).toEqual(['SSH client: sftp() needs a callback (error, session)']);
      });
    });
  });

  describe('writes to a stream', () => {
    it('allows socket.write(telegram) of encodeRequest in lsv2Client.ts', () => {
      expect(rules(CONNECTION)).toEqual([]);
    });

    it('finds a write of anything else in lsv2Client.ts', () => {
      const write = '.write() to a stream: only socket.write(telegram) of encodeRequest in lsv2Client.ts';
      expect(rules(CONNECTION.replace('socket.write(telegram)', "socket.write(Buffer.from('x'))"))).toEqual([write]);
      expect(rules(CONNECTION.replace('socket.write(telegram)', 'socket.write(telegram, cb)'))).toEqual([write]);
      expect(rules(CONNECTION.replace('const telegram = encodeRequest', 'const telegram = frame'))).toEqual([write]);
      expect(rules(CONNECTION.replace('const telegram = encodeRequest', 'let telegram = encodeRequest'))).toEqual([write]);
      expect(rules(CONNECTION.replace('return new Promise(() => {', 'return new Promise((telegram: Buffer) => {'))).toEqual([write]);
      expect(rules(CONNECTION.replace("import { encodeRequest } from './lsv2Protocol.js';", ''))).toEqual([write]);
      expect(rules(CONNECTION.replace("from './lsv2Protocol.js'", "from './raw.js'"))).toEqual([write]);
      expect(rules(`${CONNECTION}\nfunction encodeRequest() { return Buffer.from('x'); }`)).toEqual([write]);
    });

    it('finds end with bytes, pipe and write in the other files', () => {
      expect(rules('socket.end(telegram);')).toEqual(['.end() to a stream: only socket.write(telegram) of encodeRequest in lsv2Client.ts']);
      expect(rules('source.pipe(socket);')).toEqual(['.pipe() to a stream: only socket.write(telegram) of encodeRequest in lsv2Client.ts']);
      expect(rules("header.write(command, 4, 'latin1');", 'lsv2Protocol.ts'))
        .toEqual(['.write() to a stream: only socket.write(telegram) of encodeRequest in lsv2Client.ts']);
      expect(rules('const telegram = encodeRequest(c); socket.write(telegram);', 'lsv2PlcReader.ts'))
        .toEqual(['.write() to a stream: only socket.write(telegram) of encodeRequest in lsv2Client.ts']);
    });

    it('allows end() with no bytes, the Buffer write methods, and the writes of the fake controls', () => {
      expect(rules('socket.end(); buffer.writeUInt32BE(1, 0); buffer.writeUInt8(1, 4);')).toEqual([]);
      expect(rules('socket.write(reply); stream.end(reply);', 'testSupport.ts')).toEqual([]);
    });
  });

  it('finds encodeAnswer, which builds any S_ or T_ telegram, outside testSupport.ts', () => {
    expect(rules('export function encodeAnswer(answer: string) {}', 'lsv2Protocol.ts')).toEqual(['encodeAnswer outside testSupport.ts']);
    expect(rules('export function encodeAnswer(answer: string) {}', 'testSupport.ts')).toEqual([]);
  });

  it('has no false finding on reads, file names, comments about SFTP and RegExp exec', () => {
    expect(rules("open(path, 'r'); openLsv2Stream(options); const file = open(x, 'data.bin'); /^a/.exec(text); // SFTP is not used")).toEqual([]);
  });

  it('gives the line of each finding', () => {
    expect(readOnlyViolations('lsv2Client.ts', "ok;\nimport fs from 'fs';")).toEqual([{ line: 2, rule: 'import of fs', text: "import fs from 'fs';" }]);
  });
});

describe('the PLC read tables', () => {
  it('finds an import of the survey table in each source file of the connector, also the reader and the fake controls', () => {
    for (const file of ['HeidenhainConnector.ts', 'lsv2PlcReader.ts', 'lsv2Client.ts', 'plcReads.ts', 'testSupport.ts']) {
      expect(rules("import { PLC_SURVEY_READS } from './plcSurveyReads.js';", file)).toEqual(['import of plcSurveyReads: only the PLC recorder reads it']);
      expect(rules("export * from './plcSurveyReads';", file)).toEqual(['import of plcSurveyReads: only the PLC recorder reads it']);
      expect(rules("const survey = await import('./plcSurveyReads.js');", file)).toEqual(['import of plcSurveyReads: only the PLC recorder reads it']);
    }
  });

  it('allows a type import of the survey module', () => {
    expect(rules("import type { SurveyChunk } from './plcSurveyReads.js';")).toEqual([]);
  });

  it('allows plcReadTable only in plcReads.ts and plcSurveyReads.ts, so that no other table exists', () => {
    const table = "const T = plcReadTable('T', [{ name: 'all', region: 'word', address: 64, length: 100000 }]);";
    expect(rules(table, 'plcReads.ts')).toEqual([]);
    expect(rules(`import { plcReadTable } from './plcReads.js';\n${table}`, 'plcSurveyReads.ts')).toEqual([]);
    expect(rules(`import { plcReadTable } from './plcReads.js';\n${table}`, 'HeidenhainConnector.ts'))
      .toEqual(['plcReadTable outside plcReads.ts and plcSurveyReads.ts', 'plcReadTable outside plcReads.ts and plcSurveyReads.ts']);
  });
});

describe('recorderViolations', () => {
  const recorder = (text: string, file = 'heidenhain-plc-record.ts') => recorderViolations(file, text).map(violation => violation.rule);

  /** Like the recorder: files, the keyboard, and the PLC reader with the survey table */
  const RECORDER = `
import { appendFileSync, readFileSync, writeFileSync } from 'fs';
import { createInterface } from 'readline';
import { openPlcReader } from '../src/machines/heidenhain/lsv2PlcReader.js';
import type { SshTunnelOptions } from '../src/machines/heidenhain/lsv2Transport.js';
import { PLC_SURVEY_READS } from '../src/machines/heidenhain/plcSurveyReads.js';
const reader = await openPlcReader(options, undefined, PLC_SURVEY_READS);
writeFileSync('index.json', text); appendFileSync('events.jsonl', line);
createInterface({ input: process.stdin }).on('line', mark).close();
`;

  it('allows the recorder: files, the keyboard, and the PLC reader with the survey table', () => {
    expect(recorder(RECORDER)).toEqual([]);
  });

  it('finds an import of a module that opens a connection or starts a process, in each form', () => {
    for (const module of ['ssh2', 'net', 'node:net', 'child_process', 'node:child_process', 'tls', 'dgram', 'http', 'https', 'http2', 'worker_threads', 'cluster', 'module']) {
      const name = module.replace(/^node:/, '');
      expect(recorder(`import x from '${module}';`), module).toEqual([`import of ${name} in the PLC recorder`]);
    }
    expect(recorder("const { Client } = require('ssh2');")).toEqual(['import of ssh2 in the PLC recorder']);
    expect(recorder("const net = await import('node:net');")).toEqual(['import of net in the PLC recorder']);
    expect(recorder('await import(name);')).toEqual(['import with a computed name']);
  });

  it('finds a value import of the transport: the recorder opens its connection only through openPlcReader', () => {
    expect(recorder("import { openSshTunnel } from '../src/machines/heidenhain/lsv2Transport.js';"))
      .toEqual(['import of lsv2Transport in the PLC recorder: use openPlcReader']);
  });

  it('finds a write to a stream, a write-type LSV2 command, the fake controls and a new read table', () => {
    expect(recorder('socket.write(bytes);')).toEqual(['.write() to a stream in the PLC recorder']);
    expect(recorder('stream.end(bytes); source.pipe(target);')).toEqual(['.end() to a stream in the PLC recorder', '.pipe() to a stream in the PLC recorder']);
    expect(recorder("request('C_MB', payload);")).toEqual(['write-type LSV2 command']);
    expect(recorder("import { onlyReads } from '../src/machines/heidenhain/testSupport.js';")).toEqual(['import of testSupport']);
    expect(recorder('encodeAnswer(x);')).toEqual(['encodeAnswer outside testSupport.ts']);
    expect(recorder("plcReadTable('ALL', [])")).toEqual(['plcReadTable outside plcReads.ts and plcSurveyReads.ts']);
  });

  it('allows a close with no bytes', () => {
    expect(recorder('keyboard.close(); stream.end();')).toEqual([]);
  });
});

describe('isRecorderSource', () => {
  it('takes the scripts of the PLC recorder and their modules, not the tests and not the probe', () => {
    expect(['heidenhain-plc-record.ts', 'heidenhain-plc-diff.ts', 'heidenhain-plc/recorder.ts', 'heidenhain-plc/diff.ts'].every(isRecorderSource)).toBe(true);
    expect(['heidenhain-plc/recorder.test.ts', 'heidenhain-probe.ts', 'other.ts', 'tsconfig.json'].some(isRecorderSource)).toBe(false);
  });
});

describe('isConnectorSource', () => {
  it('takes the TypeScript and JavaScript files, not the tests', () => {
    expect(['a.ts', 'a.js', 'a.mts', 'a.cts', 'a.mjs', 'a.cjs', 'sub/a.ts'].every(isConnectorSource)).toBe(true);
    expect(['a.test.ts', 'a.test.mjs', 'a.test.cjs', 'a.d.ts', 'README.md', 'a.json'].some(isConnectorSource)).toBe(false);
  });
});

describe('readOnlyCommandsIn', () => {
  it('reads the list of READ_ONLY_COMMANDS', () => {
    expect(readOnlyCommandsIn("export const READ_ONLY_COMMANDS = ['A_LG', 'R_RI'] as const;")).toEqual(['A_LG', 'R_RI']);
    expect(readOnlyCommandsIn('no list')).toEqual([]);
  });
});

describe('loginNamesIn', () => {
  it('reads the values of LOGIN, and marks a value that is not a plain text', () => {
    expect(loginNamesIn("export const LOGIN = { /** a */ INSPECT: 'INSPECT', DNC: 'DNC' } as const;")).toEqual(['INSPECT', 'DNC']);
    expect(loginNamesIn("const LOGIN = { A: 'A', B: name, ...OTHER };")).toEqual(['A', '?', '?']);
    expect(loginNamesIn('const OTHER = {};')).toEqual([]);
  });
});

describe('constantIn', () => {
  it('gives the text of a top-level const', () => {
    expect(constantIn('const A = new Set<string>(LIST);\nfunction f() { const B = 1; }', 'A')).toBe('new Set<string>(LIST)');
    expect(constantIn('function f() { const B = 1; }', 'B')).toBeUndefined();
  });
});
