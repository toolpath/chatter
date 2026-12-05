import type { Role } from '@local-chatter/shared';
import { Dialog } from '@toolpath/ui';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchMachine, trustSshHostKey } from '../../api/machines';
import { CurrentUserContext } from '../../components/CurrentUser';
import { testMachine } from '../../test/testMachine';
import type { Machine } from '../../types';
import { HeidenhainNotices } from './HeidenhainNotices';

vi.mock('../../api/machines', () => ({
  fetchMachine: vi.fn(),
  trustSshHostKey: vi.fn(),
}));

const SAVED = `SHA256:${'A'.repeat(43)}`;
const PRESENTED = `SHA256:${'B'.repeat(43)}`;
const AGAIN = `SHA256:${'C'.repeat(43)}`;

function heidenhain(overrides: Record<string, unknown> = {}): Machine {
  return testMachine({ type: 'heidenhain', lsv2Port: 19000, sshTunnel: true, sshHostKey: SAVED, ...overrides } as never);
}

const changed = (presentedHostKey = PRESENTED) => heidenhain({ connected: false, sshHostKeyChanged: { presentedHostKey } });

function renderNotices(machine: Machine, role: Role = 'admin') {
  render(
    <CurrentUserContext.Provider value={{ username: 'sam', role }}>
      <Dialog.Provider>
        <HeidenhainNotices machine={machine} />
      </Dialog.Provider>
    </CurrentUserContext.Provider>,
  );
}

const banner = () => screen.getByRole('alert', { name: 'SSH host key changed' });
const confirmBox = () => screen.findByRole('alertdialog');

async function confirmTrust() {
  fireEvent.click(screen.getByRole('button', { name: 'Trust new host key' }));
  const box = await confirmBox();
  fireEvent.click(within(box).getByRole('button', { name: 'Trust this host key' }));
}

describe('HeidenhainNotices', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('shows nothing when the host key did not change', () => {
    renderNotices(heidenhain());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it.each<Role>(['operator', 'viewer'])('shows the presented key to the role %s, with no button', role => {
    renderNotices(changed(), role);

    expect(within(banner()).getByText(PRESENTED)).toBeInTheDocument();
    expect(within(banner()).getByRole('link', { name: 'How to check the host key' }))
      .toHaveAttribute('href', expect.stringMatching(/\/guide\/heidenhain#host-key$/));
    expect(within(banner()).queryByRole('button')).not.toBeInTheDocument();
  });

  it('repeats the key in the confirm box, and trusts nothing when the Admin cancels', async () => {
    renderNotices(changed());

    fireEvent.click(screen.getByRole('button', { name: 'Trust new host key' }));
    const box = await confirmBox();
    expect(within(box).getByText(PRESENTED)).toBeInTheDocument();
    fireEvent.click(within(box).getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(trustSshHostKey).not.toHaveBeenCalled();
  });

  it('trusts exactly the key that the notice shows, and then removes the notice', async () => {
    vi.mocked(trustSshHostKey).mockResolvedValue(heidenhain({ sshHostKey: PRESENTED }));
    renderNotices(changed());

    await confirmTrust();

    expect(await screen.findByText('Chatter trusts the new host key. It connects to the control again now.')).toBeInTheDocument();
    expect(trustSshHostKey).toHaveBeenCalledWith('m1', PRESENTED);
    expect(screen.queryByRole('alert', { name: 'SSH host key changed' })).not.toBeInTheDocument();
  });

  it('shows the text of the server and the newest key when the key changed again (409)', async () => {
    const reason = 'The host key of the control changed again. Chatter trusted nothing. Check the new key, then trust it.';
    vi.mocked(trustSshHostKey).mockRejectedValue(new Error(reason));
    vi.mocked(fetchMachine).mockResolvedValue(changed(AGAIN));
    renderNotices(changed());

    await confirmTrust();

    expect(await screen.findByText(reason)).toBeInTheDocument();
    expect(await within(banner()).findByText(AGAIN)).toBeInTheDocument();
    expect(within(banner()).queryByText(PRESENTED)).not.toBeInTheDocument();
  });
});
