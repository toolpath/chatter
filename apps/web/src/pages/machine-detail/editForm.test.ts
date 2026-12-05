import { describe, expect, it } from 'vitest';
import {
  EMPTY_EDIT_FORM, editFormFromMachine, editFormToUpdate, ftpPasswordHint, opcuaPasswordHint, sshSecretMoves, sshSecretMustTypeAgain, withoutPasswordChange,
} from './editForm';
import { testMachine } from '../../test/testMachine';
import type { MacroConfig } from '../../types';

describe('editFormToUpdate', () => {
  it('does not send a macro row that has no location yet', () => {
    const macros = [{ location: 500, name: 'Parts' }, { location: '' as unknown as number, name: '' }] as MacroConfig[];

    expect(editFormToUpdate({ ...EMPTY_EDIT_FORM, macros }).macros).toEqual([{ location: 500, name: 'Parts' }]);
  });

  it('makes the message types numbers and drops bad entries', () => {
    const update = editFormToUpdate({ ...EMPTY_EDIT_FORM, ignoredMessageTypes: ['2', 'x', '7'] });

    expect(update.ignoredMessageTypes).toEqual([2, 7]);
  });
});

describe('the FTP password in editFormToUpdate', () => {
  it('does not send a password when the box is empty, so the saved one stays', () => {
    const update = editFormToUpdate(EMPTY_EDIT_FORM);

    expect(update).not.toHaveProperty('ftpPassword');
    expect(update).not.toHaveProperty('removeFtpPassword');
  });

  it('sends a typed password', () => {
    expect(editFormToUpdate({ ...EMPTY_EDIT_FORM, ftpPassword: 'new-secret' }).ftpPassword).toBe('new-secret');
  });

  it('sends an empty password to remove the saved one', () => {
    expect(editFormToUpdate({ ...EMPTY_EDIT_FORM, removeFtpPassword: true }).ftpPassword).toBe('');
  });

  it('sends a typed password also after "Remove password"', () => {
    const form = { ...EMPTY_EDIT_FORM, ftpPassword: 'new-secret', removeFtpPassword: true };

    expect(editFormToUpdate(form).ftpPassword).toBe('new-secret');
  });
});

describe('withoutPasswordChange', () => {
  it('clears the typed password and the remove choice', () => {
    const form = { ...EMPTY_EDIT_FORM, name: 'Speedio', ftpPassword: 'new-secret', removeFtpPassword: true };

    expect(withoutPasswordChange(form)).toEqual({ ...EMPTY_EDIT_FORM, name: 'Speedio' });
  });
});

describe('ftpPasswordHint', () => {
  const saved = { ...EMPTY_EDIT_FORM, host: '192.168.1.50' };
  const textOf = (form: typeof saved, hasSavedPassword: boolean) => ftpPasswordHint(form, hasSavedPassword, saved).text;

  it('says when no password is saved', () => {
    expect(textOf(saved, false)).toBe('No password is saved.');
  });

  it('says that an empty box keeps the saved password', () => {
    expect(ftpPasswordHint(saved, true, saved)).toEqual({ text: 'A password is saved. Leave this empty to keep it.', mustTypeAgain: false });
  });

  it('says that the saved password will be removed', () => {
    expect(textOf({ ...saved, removeFtpPassword: true }, true)).toBe('The saved password is removed when you click Save changes.');
  });

  it('says that a typed password will be saved', () => {
    expect(textOf({ ...saved, ftpPassword: 'x' }, true)).toBe('This new password is saved when you click Save changes.');
  });

  it('asks for the saved password again after a new IP address or FTP port, as the server does', () => {
    const typeAgain = {
      text: 'Type the password again. You changed the IP address or the FTP port. Chatter does not send a saved password to a new address. '
        + 'To use no password, click Remove password.',
      mustTypeAgain: true,
    };
    expect(ftpPasswordHint({ ...saved, host: '192.168.1.99' }, true, saved)).toEqual(typeAgain);
    expect(ftpPasswordHint({ ...saved, ftpPort: 2121 }, true, saved)).toEqual(typeAgain);
  });

  it('does not ask again for spaces around the IP address, a new username, or a new port of the OPC UA password', () => {
    expect(ftpPasswordHint({ ...saved, host: ' 192.168.1.50 ' }, true, saved).mustTypeAgain).toBe(false);
    // The server refuses an empty IP address with "Host is required" first
    expect(ftpPasswordHint({ ...saved, host: '   ' }, true, saved).mustTypeAgain).toBe(false);
    expect(ftpPasswordHint({ ...saved, ftpUser: 'operator' }, true, saved).mustTypeAgain).toBe(false);
    expect(ftpPasswordHint({ ...saved, opcuaPort: 4841 }, true, saved).mustTypeAgain).toBe(false);
  });

  it('does not ask again when the user types or removes the password, or when none is saved', () => {
    const moved = { ...saved, host: '192.168.1.99' };
    expect(ftpPasswordHint({ ...moved, ftpPassword: 'x' }, true, saved).mustTypeAgain).toBe(false);
    expect(ftpPasswordHint({ ...moved, removeFtpPassword: true }, true, saved).mustTypeAgain).toBe(false);
    expect(ftpPasswordHint(moved, false, saved).mustTypeAgain).toBe(false);
  });
});

describe('the Siemens settings in the edit form', () => {
  const siemens = testMachine({
    type: 'siemens', opcuaPort: 4841, opcuaUser: 'OpcUaClient', hasOpcuaPassword: true, opcuaSecurity: 'signAndEncrypt',
  } as never);

  it('fills the OPC UA settings from the machine, with the password box empty', () => {
    expect(editFormFromMachine(siemens)).toMatchObject({
      opcuaPort: 4841, opcuaUser: 'OpcUaClient', opcuaPassword: '', removeOpcuaPassword: false, opcuaSecurity: 'signAndEncrypt',
    });
  });

  it('uses port 4840, anonymous and no security for a machine that has none set', () => {
    expect(editFormFromMachine(testMachine({ type: 'siemens' } as never)))
      .toMatchObject({ opcuaPort: 4840, opcuaUser: '', opcuaSecurity: 'none' });
  });

  it('keeps the saved OPC UA password when the box is empty, and sends a typed or removed one', () => {
    const form = editFormFromMachine(siemens);
    expect(editFormToUpdate(form)).not.toHaveProperty('opcuaPassword');
    expect(editFormToUpdate(form)).not.toHaveProperty('removeOpcuaPassword');
    expect(editFormToUpdate({ ...form, opcuaPassword: 'new' }).opcuaPassword).toBe('new');
    expect(editFormToUpdate({ ...form, removeOpcuaPassword: true }).opcuaPassword).toBe('');
  });

  it('keeps the two passwords apart', () => {
    const update = editFormToUpdate({ ...EMPTY_EDIT_FORM, ftpPassword: 'ftp', removeOpcuaPassword: true });
    expect(update).toMatchObject({ ftpPassword: 'ftp', opcuaPassword: '' });
  });

  it('clears both typed passwords after a save', () => {
    const form = { ...EMPTY_EDIT_FORM, ftpPassword: 'a', opcuaPassword: 'b', removeOpcuaPassword: true };
    expect(withoutPasswordChange(form)).toEqual(EMPTY_EDIT_FORM);
  });

  it('tells what happens to the OPC UA password', () => {
    expect(opcuaPasswordHint(EMPTY_EDIT_FORM, true, EMPTY_EDIT_FORM).text).toBe('A password is saved. Leave this empty to keep it.');
    expect(opcuaPasswordHint({ ...EMPTY_EDIT_FORM, removeOpcuaPassword: true }, true, EMPTY_EDIT_FORM).text)
      .toBe('The saved password is removed when you click Save changes.');
  });

  it('asks for the saved OPC UA password again after a new OPC UA port, and not after a new FTP port', () => {
    expect(opcuaPasswordHint({ ...EMPTY_EDIT_FORM, opcuaPort: 4841 }, true, EMPTY_EDIT_FORM).text)
      .toBe('Type the password again. You changed the IP address or the OPC UA port. Chatter does not send a saved password to a new address. '
        + 'To use no password, click Remove password.');
    expect(opcuaPasswordHint({ ...EMPTY_EDIT_FORM, ftpPort: 2121 }, true, EMPTY_EDIT_FORM).mustTypeAgain).toBe(false);
  });
});

describe('the HEIDENHAIN settings in the edit form', () => {
  it('fills the LSV2 port from the machine, or 19000', () => {
    expect(editFormFromMachine(testMachine({ type: 'heidenhain', lsv2Port: 19001 } as never)).lsv2Port).toBe(19001);
    expect(editFormFromMachine(testMachine({ type: 'heidenhain' } as never)).lsv2Port).toBe(19000);
  });
});

describe('the HEIDENHAIN SSH tunnel in the edit form', () => {
  const tnc = testMachine({
    type: 'heidenhain', lsv2Port: 19000, sshTunnel: true, sshUser: 'user', sshPort: 22,
    hasSshPassword: false, hasSshPrivateKey: true, hasSshPassphrase: false, sshHostKey: 'SHA256:abc',
  } as never);

  it('fills the tunnel settings, with the secret boxes empty', () => {
    expect(editFormFromMachine(tnc)).toMatchObject({
      sshTunnel: true, sshUser: 'user', sshPort: 22, sshPassword: '', sshPrivateKey: '', sshPassphrase: '', forgetSshHostKey: false,
    });
  });

  it('keeps the saved key when the box is empty, and sends a new or removed one', () => {
    const form = editFormFromMachine(tnc);
    const update = editFormToUpdate(form);
    expect(update).not.toHaveProperty('sshPrivateKey');
    expect(update).not.toHaveProperty('sshPassword');
    expect(update).not.toHaveProperty('removeSshPrivateKey');
    expect(update).not.toHaveProperty('sshHostKey');
    expect(editFormToUpdate({ ...form, sshPrivateKey: 'KEY' }).sshPrivateKey).toBe('KEY');
    expect(editFormToUpdate({ ...form, removeSshPrivateKey: true }).sshPrivateKey).toBe('');
  });

  it('forgets the saved host key only when asked', () => {
    expect(editFormToUpdate({ ...editFormFromMachine(tnc), forgetSshHostKey: true }).sshHostKey).toBe('');
  });

  it('empties the typed secrets after a save', () => {
    const saved = withoutPasswordChange({ ...editFormFromMachine(tnc), sshPassword: 'pw', sshPrivateKey: 'KEY', forgetSshHostKey: true });
    expect(saved).toMatchObject({ sshPassword: '', sshPrivateKey: '', forgetSshHostKey: false, sshTunnel: true });
  });
});

// The server refuses these saves (checkSavedPasswordsStay), so the form asks first
describe('sshSecretMustTypeAgain', () => {
  const saved = { ...EMPTY_EDIT_FORM, host: '192.168.1.80', sshTunnel: true, sshPort: 22 };

  it('is true for a saved SSH secret after a new IP address or a new SSH port', () => {
    expect(sshSecretMustTypeAgain({ ...saved, host: '192.168.1.99' }, saved, 'sshPassword', true)).toBe(true);
    expect(sshSecretMustTypeAgain({ ...saved, sshPort: 2222 }, saved, 'sshPrivateKey', true)).toBe(true);
    expect(sshSecretMustTypeAgain({ ...saved, sshPort: 2222 }, saved, 'sshPassphrase', true)).toBe(true);
  });

  it('is false when the secret is typed again or removed, or when none is saved', () => {
    const moved = { ...saved, host: '192.168.1.99' };
    expect(sshSecretMustTypeAgain({ ...moved, sshPassword: 'x' }, saved, 'sshPassword', true)).toBe(false);
    expect(sshSecretMustTypeAgain({ ...moved, removeSshPrivateKey: true }, saved, 'sshPrivateKey', true)).toBe(false);
    expect(sshSecretMustTypeAgain(moved, saved, 'sshPassphrase', false)).toBe(false);
  });

  it('is false after a change that keeps the SSH server: the SSH user, the LSV2 port, the FTP port, or spaces around the IP address', () => {
    const form = { ...saved, sshUser: 'operator', lsv2Port: 19001, ftpPort: 2121, host: ' 192.168.1.80 ' };
    expect(sshSecretMustTypeAgain(form, saved, 'sshPassword', true)).toBe(false);
  });

  it('looks only at the secret that it is asked about', () => {
    const form = { ...saved, host: '192.168.1.99', sshPassword: 'x' };
    expect(sshSecretMustTypeAgain(form, saved, 'sshPassword', true)).toBe(false);
    expect(sshSecretMustTypeAgain(form, saved, 'sshPrivateKey', true)).toBe(true);
  });
});

describe('sshSecretMoves', () => {
  const saved = { ...EMPTY_EDIT_FORM, host: '192.168.1.80', sshPort: 22 };

  it('stays true after the user types the secret again or removes it, so the boxes do not close', () => {
    const moved = { ...saved, host: '192.168.1.99' };
    expect(sshSecretMoves({ ...moved, sshPassword: 'x' }, saved, true)).toBe(true);
    expect(sshSecretMoves({ ...moved, removeSshPassword: true }, saved, true)).toBe(true);
    expect(sshSecretMoves({ ...saved, sshPort: 2222 }, saved, true)).toBe(true);
  });

  it('is false with no saved secret, or at the saved address', () => {
    expect(sshSecretMoves({ ...saved, host: '192.168.1.99' }, saved, false)).toBe(false);
    expect(sshSecretMoves({ ...saved, sshUser: 'operator' }, saved, true)).toBe(false);
  });
});
