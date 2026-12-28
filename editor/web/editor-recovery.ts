import { isWaiting } from './everything-coming.ts';

/** Stop before mounting the workbench or taking over the engine when the disk may be incomplete. */
export async function canOpenEditor({ check = isWaiting, beforeRecovery }: { check?: typeof isWaiting; beforeRecovery?: () => void } = {}): Promise<boolean> {
  let pending: boolean;
  try {
    pending = await check();
    if (!pending) return true;
  } catch (error) {
    console.error('Restore status unavailable', error);
    pending = false;
  }

  beforeRecovery?.();
  const resume = () => location.replace(new URL('everything.html', location.href).href);
  // An open workbench can veto navigation with unsaved changes. Keep the action available after Stay.
  if (beforeRecovery || !pending) {
    document.getElementById('starting')?.remove();
    const dialog = document.createElement('dialog');
    dialog.id = 'restore-problem';
    dialog.setAttribute('closedby', 'none');
    dialog.setAttribute('aria-label', 'Backup and restore');
    const retry = document.createElement('button');
    retry.textContent = pending ? 'Continue Restore' : 'Try Again';
    retry.onclick = pending ? resume : () => location.reload();
    if (pending) dialog.append(retry);
    else {
      const message = document.createElement('p');
      message.id = 'restore-message';
      message.textContent = 'Restore status unavailable.';
      dialog.setAttribute('aria-describedby', message.id);
      dialog.append(message, retry);
    }
    document.documentElement.append(dialog);
    dialog.showModal();
  }
  if (pending) resume();
  return false;
}
