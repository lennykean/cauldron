// What a dialog can show, and that there is only one at a time. page-dialog.ts draws it.

export interface DialogChoice {
  value: string;
  label: string;
  /** One line below while it is chosen: what this gives away, or protects from. */
  about?: string;
}

export interface DialogField {
  name: string;
  label: string;
  /** What somebody else says about it. */
  quote?: string;
  isSecret?: boolean;
  /** What is in it at first. */
  value?: string;
  /** The only possible values, as they are shown. */
  choices?: DialogChoice[];
  /** With this choice, people type something. That is the value then. */
  typed?: string;
  /** It is a file or a folder of the PC. */
  takesFiles?: boolean;
  /** Answers as soon as something was pasted, without a button. */
  answersPaste?: boolean;
}

export interface DialogButton {
  id: string;
  label: string;
  /** Goes to the clipboard with the click. */
  copies?: string;
  /** Opens in a new tab with the click. */
  opens?: string;
  /** What few people need, on pointing to it and with the keyboard on it. */
  tip?: string;
  /** Enter presses it as soon as something is in a field. Without that, Enter presses the first button. */
  submits?: boolean;
}

/** marks.ts has the marks for code and names in these texts. */
export interface DialogContent {
  title: string;
  text?: string[];
  /** The words of somebody else, just as they are. */
  quote?: string;
  /** Something to type somewhere else. */
  code?: string;
  /** What would run. */
  command?: string;
  fields?: DialogField[];
  /** What goes into which field if somebody pastes this. Undefined if it is only for one. */
  onPaste?(text: string): Record<string, string> | undefined;
  /** What goes on right now. */
  progress?: string;
  problem?: string;
  buttons: DialogButton[];
  /** One that few people need. */
  link?: DialogButton;
  note?: string;
  /**
   * It opens aside: all keys go on to where the cursor is, and none answers. Only for questions without a field, and with
   * an agent that asks: people often type to it at this moment.
   */
  leavesKeyboard?: boolean;
  /** The question changed from outside while somebody was still busy with it, not in reply to their answer. */
  fromOutside?: boolean;
}

export interface DialogAnswer {
  /** The one that was pressed, `paste` after pasting into a field, or `cancel` if somebody closed the dialog. */
  button: string;
  /** What is in the fields. */
  values: Record<string, string>;
  /** The files that somebody has chosen, by field. */
  files?: Record<string, File[]>;
}

/**
 * Where a dialog is. It has the keyboard in each of them, so that no password ends up in a terminal. In the `middle`,
 * nothing else goes on: somebody has just started what asks. At the `top` and in the `corner`, people can go on with
 * their work: they click beside it, and it goes aside.
 */
export type DialogPlace = 'middle' | 'top' | 'corner';

export interface Dialog {
  /** Shows this, and resolves with what somebody does next. A second call changes what the dialog shows. */
  ask(content: DialogContent): Promise<DialogAnswer>;
  /** Says below everything else what comes after this one. Nothing else in the dialog changes with it. */
  sayNext?(text: string): void;
  close(): void;
}

export type ShowDialog = <T>(work: (dialog: Dialog) => Promise<T>, signal: AbortSignal, place: DialogPlace) => Promise<T | undefined>;

/**
 * Opens a dialog for as long as `work` takes. If `signal` is aborted, the dialog closes, and the result is undefined.
 * There is only one at a time: the others wait.
 */
export function oneAtATime(open: (place: DialogPlace) => Dialog): ShowDialog {
  let last: Promise<unknown> = Promise.resolve();

  async function show<T>(work: (dialog: Dialog) => Promise<T>, signal: AbortSignal, place: DialogPlace): Promise<T | undefined> {
    if (signal.aborted) return undefined;
    const stopped = new Promise<undefined>((resolve) => signal.addEventListener('abort', () => resolve(undefined), { once: true }));
    const dialog = open(place);
    try {
      // The work can be in the middle of something, and must not open the dialog again after that.
      const ask: Dialog['ask'] = (content) => (signal.aborted ? new Promise(() => {}) : dialog.ask(content));
      return await Promise.race([work({ ask, sayNext: (text) => dialog.sayNext?.(text), close: () => dialog.close() }), stopped]);
    } finally {
      dialog.close();
    }
  }

  return (work, signal, place) => {
    const turn = last.then(() => show(work, signal, place));
    last = turn.catch(() => {});
    return turn;
  };
}
