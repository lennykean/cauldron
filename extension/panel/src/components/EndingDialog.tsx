import { useId, useLayoutEffect, useRef, useState } from 'react';
import { answersOf, linesOf, messageOf, titleOf, type Ending } from '@cauldron/shared';
import { askForUnsaved } from '../../../container-tools/unsaved.ts';

export function EndingDialog({ ending, onConfirm, onCancel }: { ending: Ending; onConfirm(): void; onCancel(): void }) {
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [unsaved, setUnsaved] = useState(ending.unsaved);

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  const answer = async (saves: boolean) => {
    if (!saves) return onConfirm();
    setSaving(true);
    setProblem(undefined);
    try {
      const left = await askForUnsaved(ending.place, true);
      // Cancel or a disconnect can close the dialog while a window saves.
      if (!dialog.current?.open) return;
      if (left.windows < ending.unsaved.windows) return setProblem('Save unconfirmed.');
      if (left.files.length || left.silent) {
        setUnsaved(left);
        return setProblem('Save failed.');
      }
      onConfirm();
    } catch (error) {
      setProblem(`Save failed: ${messageOf(error)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <dialog ref={dialog} aria-labelledby={id} aria-describedby={`${id}-text`} onCancel={onCancel}>
      <h2 id={id}>{titleOf(ending)}</h2>
      <div id={`${id}-text`}>
        {linesOf({ ...ending, unsaved }).map(({ title, parts }) => (
          <p key={title}>
            <b>{title}</b> {parts.map(({ strong, text }) => [strong, text].filter(Boolean).join(' ')).join(', ')}
          </p>
        ))}
        {ending.act === 'remove' && <p>Files outside mounts will be lost.</p>}
      </div>
      {problem && <p role="alert" className="error">{problem}</p>}
      <div className="buttons">
        {answersOf(ending).map(({ text, saves }, index) => (
          <button key={text} type="button" className={index === 0 ? 'button' : 'button secondary'} disabled={saving} onClick={() => answer(saves)}>
            {saves && saving ? 'Saving…' : text}
          </button>
        ))}
        <button ref={(button) => button?.setAttribute('autofocus', '')} type="button" className="button secondary" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </dialog>
  );
}
