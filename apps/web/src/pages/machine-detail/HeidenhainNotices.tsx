import { Dialog } from '@toolpath/ui';
import { useCan } from '../../components/CurrentUser';
import { Button } from '../../components/ui/Button';
import { DocsLink } from '../../components/ui/DocsLink';
import { Notice } from '../../components/ui/Notice';
import { fetchMachine, trustSshHostKey } from '../../api/machines';
import type { Machine } from '../../types';
import { ActionResultNotice, useConfirmedAction, useStatusWithReply } from './opcuaCertificate';

const TRUSTED_TEXT = 'Chatter trusts the new host key. It connects to the control again now.';

function HostKey({ hostKey }: { hostKey: string }) {
  return <code className="break-all font-mono text-[0.8125rem] text-zinc-50">{hostKey}</code>;
}

/**
 * The SSH host key of a HEIDENHAIN control changed, as the certificate of a Siemens control (SiemensNotices).
 * Each role sees the notice, because it is status. Only an Admin gets the button to trust exactly the key that it shows.
 */
export function HeidenhainNotices({ machine }: { machine: Machine }) {
  const [shown, showStatus] = useStatusWithReply(machine);
  const action = useConfirmedAction();
  const canManage = useCan('manage-machines');
  const presented = shown.type === 'heidenhain' ? shown.sshHostKeyChanged?.presentedHostKey : undefined;

  const trust = async (hostKey: string) => {
    // After an error the status can be old, for example when the host key changed again. So load it again.
    const reload = async () => showStatus(await fetchMachine(machine.id).catch(() => machine));
    // Send exactly the host key that the Admin saw
    const status = await action.run(<TrustHostKeyDialog hostKey={hostKey} />, () => trustSshHostKey(machine.id, hostKey), TRUSTED_TEXT, reload);
    if (status) showStatus(status);
  };

  return (
    <>
      {presented && (
        <Notice tone="error" title="SSH host key changed">
          <div className="flex flex-col gap-2.5">
            <p className="m-0">
              The control shows a different SSH host key. Chatter does not send the SSH login until an Admin trusts the new
              key. A reinstalled or replaced control can be the cause. But a different device at the address of the control
              also shows a different key.{' '}
              <DocsLink page="guide/heidenhain#host-key">How to check the host key</DocsLink>
            </p>
            <HostKey hostKey={presented} />
            {canManage && (
              <div>
                <Button size="sm" variant="primary" onClick={() => trust(presented)} disabled={action.isBusy}>Trust new host key</Button>
              </div>
            )}
          </div>
        </Notice>
      )}
      <ActionResultNotice result={action.result} onClose={action.clearResult} />
    </>
  );
}

/** The confirm box before an Admin trusts a new host key. It repeats the key that Chatter sends. */
function TrustHostKeyDialog({ hostKey }: { hostKey: string }) {
  return (
    <Dialog variant="danger">
      <Dialog.Title>Trust the new host key?</Dialog.Title>
      <Dialog.Message>
        Compare this key with the host key of the control. Trust it only when it is the same. Then Chatter sends the SSH
        login to the device that shows this key.
        <div className="pt-3">
          <HostKey hostKey={hostKey} />
        </div>
      </Dialog.Message>
      <Dialog.Actions>
        <Dialog.Dismiss>Cancel</Dialog.Dismiss>
        <Dialog.Confirm>Trust this host key</Dialog.Confirm>
      </Dialog.Actions>
    </Dialog>
  );
}
