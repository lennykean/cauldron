// A dialog in the page, in the look of VS Code's own. Those that VS Code offers to extensions close with the first
// click, and nobody else can close them. This one can stay while somebody signs in in another tab, and it goes away
// by itself when it is done, or when Ctrl-C has ended the command that asked.

import type { Dialog, DialogAnswer, DialogButton, DialogContent, DialogField, DialogPlace } from './dialog.ts';
import { FieldInput } from './field-input.ts';
import type { LastInput } from './last-input.ts';
import { make } from './make.ts';
import './page-dialog.css';

/**
 * A program can ask while somebody types in the editor, and their next key must not be the answer. Chromium waits as
 * long before its own questions take one. In milliseconds.
 */
const TOO_SOON = 500;

/**
 * After a key that was meant for something else, the dialog takes none until the person has paused for this long. In
 * milliseconds.
 */
const PAUSE = 500;

/** VS Code has other fonts and another order of buttons on each system, and says so on its own element. */
const systemOf = (workbench: Element | null) => ['mac', 'windows', 'linux'].find((name) => workbench?.classList.contains(name)) ?? 'linux';

/** The key that leads to the agent. While a question lies aside, it leads into that, and back. */
const isSwitch = ({ code, ctrlKey, metaKey, altKey, shiftKey }: KeyboardEvent, system: string) =>
  code === 'KeyI' && ctrlKey && !shiftKey && (system === 'mac' ? metaKey && !altKey : altKey && !metaKey);
const SWITCH = { mac: '⌃⌘I', others: 'Ctrl+Alt+I' };

/** Those that hold the keyboard. The last one is in front. */
const holders: PageDialog[] = [];

/**
 * While it is open, no key reaches anything else, also if a terminal asks for the keyboard later: people type passwords
 * here. As a modal dialog, it makes everything else inert, and frames too. One that is not in the middle goes aside when
 * somebody clicks beside it. Then the keyboard is where it was before, until they click into the dialog again.
 */
export class PageDialog implements Dialog {
  readonly #element = document.createElement('dialog');
  readonly #system = systemOf(document.querySelector('.monaco-workbench'));
  #opened = performance.now();
  #fields = new Map<string, FieldInput>();
  #buttons = new Map<string, HTMLButtonElement>();
  #answer: ((answer: DialogAnswer) => void) | undefined;
  #before: Element | null = null;
  readonly #listening = new AbortController();
  #focused: HTMLElement | undefined;
  /** The last key that was meant for something else. */
  #lastKey: number;

  readonly #last: LastInput;
  /** Whether the key leads to it. */
  #hasSwitch: boolean;
  #isGoing = false;
  readonly #next = make('p', 'note next');
  /** Until then, nobody can type here: a frame could take the keyboard and read it. */
  #lockedUntil = -Infinity;

  constructor(place: DialogPlace, last: LastInput) {
    this.#last = last;
    this.#next.hidden = true;
    this.#hasSwitch = place === 'top';
    this.#lastKey = last.key;
    const dialog = this.#element;
    dialog.className = `cauldron-dialog monaco-workbench ${this.#system} ${place}`;
    dialog.tabIndex = -1;
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      this.#say('cancel');
    });
    // Chromium closes it after a second Escape, whatever we say. The event comes late, when it can be open again.
    dialog.addEventListener('close', () => this.#isHolding && !dialog.open && this.#say('cancel'));
    dialog.addEventListener('focusin', ({ target }) => {
      if (target === dialog || this.#isGoing) return;
      this.#focused = target as HTMLElement;
      if (this.#isHolding) return;
      this.#hold();
      this.#focus();
    });
    if (place !== 'middle') {
      // What is beside a modal dialog belongs to it, too.
      dialog.addEventListener('click', ({ target }) => target === dialog && this.#isHolding && this.#goAside());
      dialog.addEventListener('pointerdown', ({ target }) => target !== dialog && this.#hold());
    }
    const { signal } = this.#listening;
    for (const type of ['keydown', 'keypress', 'keyup'] as const) addEventListener(type, this.#guard, { capture: true, signal });
    // The keyboard can also go into a frame, and then no key gets here. The browser may still be busy with that.
    const takeBack = () => this.#isInFront && isInThisTab() && this.#focus();
    addEventListener('blur', () => (takeBack(), setTimeout(takeBack)), { signal });
    // What is typed here is not meant for the editor behind it.
    for (const type of ['keydown', 'keyup', 'keypress'] as const) dialog.addEventListener(type, (event) => event.stopPropagation());
  }

  /** Shows this from now on, and resolves with what somebody does next. */
  ask(content: DialogContent): Promise<DialogAnswer> {
    const active = document.activeElement;
    const focused = [...this.#fields].find(([, field]) => field.element.contains(active))?.[0];
    const fromOutside = Boolean(content.fromOutside);
    const focusedButton = fromOutside ? [...this.#buttons].find(([, button]) => button === active)?.[0] : undefined;
    const typing = fromOutside && focused && !content.problem && active instanceof HTMLInputElement && active.selectionStart !== null
      ? { start: active.selectionStart, end: active.selectionEnd, direction: active.selectionDirection } : undefined;
    const isNew = !this.#element.isConnected;
    this.#hasSwitch ||= !!content.leavesKeyboard;
    this.#show(content);
    if (isNew) {
      document.body.append(this.#element);
      if (content.leavesKeyboard) this.#goAside();
      else this.#hold();
    }
    if (this.#isHolding) {
      // Usually it is the secret that was wrong, and the next letter replaces it.
      const secret = content.problem ? content.fields?.find(({ name, isSecret }) => isSecret && this.#fields.get(name)?.value) : undefined;
      const field = this.#fields.get(focused ?? secret?.name ?? '') ?? [...this.#fields.values()].find(({ value }) => !value);
      const keptField = focused ? this.#fields.get(focused) : undefined;
      const keptButton = !content.problem && focusedButton ? this.#buttons.get(focusedButton) : undefined;
      const input = typing && keptField ? keptField.element.querySelector<HTMLInputElement>('input:not([hidden])') : undefined;
      const kept = Boolean(keptButton || (keptField && (!typing || input)));
      this.#focused = keptButton ?? input ?? field?.input;
      this.#focus();
      if (input && typing) input.setSelectionRange(typing.start, typing.end, typing.direction ?? 'none');
      if (secret && field?.input instanceof HTMLInputElement) field.input.select();
      // If the element with the keyboard vanished while waiting for an answer, pause before taking keys for the next one.
      if (fromOutside && !kept) this.#lastKey = performance.now();
    }
    if (fromOutside) this.#opened = performance.now();
    return new Promise((resolve) => (this.#answer = resolve));
  }

  sayNext(text: string): void {
    const { childNodes } = make('p', '', text);
    this.#next.replaceChildren(...childNodes);
    this.#next.hidden = !text;
  }

  get #isHolding(): boolean {
    return holders.includes(this);
  }

  get #isInFront(): boolean {
    return holders.at(-1) === this;
  }

  #hold(): void {
    if (this.#isHolding) return;
    this.#before = document.activeElement;
    if (this.#element.popover) this.#element.popover = null;
    this.#lockedUntil = this.#last.isSafeAt;
    holders.push(this);
    // This goes to the first button, which can be *Always*. Nobody has chosen that.
    const focused = this.#focused;
    this.#element.showModal();
    this.#focused = focused;
    this.#lock();
  }

  #release(): void {
    holders.splice(holders.indexOf(this), 1);
    this.#element.close();
  }

  #giveBack(): void {
    (document.activeElement as HTMLElement | null)?.blur();
    if (this.#before instanceof HTMLElement) this.#before.focus();
  }

  /** It still lies above everything, also above VS Code's own menus, and takes nothing away from the page. */
  #goAside(): void {
    if (this.#isHolding) this.#release();
    else this.#before = document.activeElement;
    this.#element.popover = 'manual';
    // This gives a dialog the keyboard, whatever it is shown as.
    this.#isGoing = true;
    this.#element.showPopover();
    this.#isGoing = false;
    this.#giveBack();
  }

  /** Somebody goes into it with a key. The next one can still be meant for what they did before. */
  #enter(): void {
    this.#hold();
    this.#focus();
    // On a busy PC, both take a while, and nobody has seen it before.
    this.#lastKey = performance.now();
  }

  get #isLocked(): boolean {
    return performance.now() < this.#lockedUntil;
  }

  #lock(): void {
    const isLocked = this.#isLocked;
    for (const input of this.#element.querySelectorAll<HTMLInputElement | HTMLSelectElement>('.field input, .field select')) input.disabled = isLocked;
    this.#element.classList.toggle('locked', isLocked && this.#fields.size > 0);
    if (!isLocked) return;
    const wait = this.#lockedUntil - performance.now();
    setTimeout(() => {
      this.#lock();
      if (this.#isInFront) this.#focus();
    }, wait);
  }

  /** Where the next key belongs. */
  #focus(): void {
    // Without this, a frame would keep it, although the element here looks as if it had it.
    window.focus();
    const focused = this.#focused?.isConnected ? this.#focused : undefined;
    (focused ?? this.#element.querySelector<HTMLElement>('.monaco-button:not(.secondary)') ?? this.#element).focus();
  }

  /** Decides about each key before anything else in the page sees it. */
  readonly #guard = (event: KeyboardEvent): void => {
    const stop = () => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    if (event.type === 'keydown' && this.#hasSwitch && isSwitch(event, this.#system) && (this.#isInFront || !holders.length)) {
      stop();
      if (event.repeat) return;
      return this.#isHolding ? this.#goAside() : this.#enter();
    }
    if (!this.#isInFront) return;
    if (!this.#element.contains(event.target as Node)) {
      stop();
      this.#focus();
    }
    const now = performance.now();
    if (this.#isLocked && this.#fields.size && event.key !== 'Escape') return stop();
    const isTyping = now - this.#lastKey < PAUSE;
    // Whoever types where nothing can be typed looks at something else, and their Return is not an answer.
    const isMisplaced = event.key.length === 1 && event.key !== ' ' && !event.metaKey && !event.ctrlKey && !this.#fields.size;
    if (!isTyping && !isMisplaced) return;
    this.#lastKey = now;
    stop();
  };

  close(): void {
    this.#say('cancel');
    this.#listening.abort();
    const hadKeyboard = this.#isHolding;
    if (hadKeyboard) this.#release();
    this.#element.remove();
    if (hadKeyboard) this.#giveBack();
  }

  #say(button: string): void {
    const answer = this.#answer;
    this.#answer = undefined;
    const fields = [...this.#fields];
    answer?.({
      button,
      values: Object.fromEntries(fields.map(([name, { value }]) => [name, value])),
      files: Object.fromEntries(fields.map(([name, { files }]) => [name, files])),
    });
  }

  #show({ title, text = [], quote, code, command, fields = [], onPaste, progress, problem, buttons, link, note, leavesKeyboard }: DialogContent): void {
    const form = make('form', 'monaco-dialog-box');
    const pressable = new Map(buttons.map((button) => [button, this.#button(button, 'monaco-button monaco-text-button')]));
    this.#buttons = new Map(buttons.map((button) => [button.id, pressable.get(button)!]));
    /** What people do next: open a page, for example, and later sign in with what they have got there. */
    const main = () => {
      const isFilled = [...this.#fields.values()].some(({ value }) => value);
      // It is never *Cancel*: somebody may press Enter twice, and then a login is already on its way.
      return (isFilled && buttons.find(({ submits }) => submits)) || buttons.find((button) => !isCancel(button));
    };
    const showMain = () => pressable.forEach((element, button) => element.classList.toggle('secondary', button !== main()));
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      pressable.get(main()!)?.click();
    });
    form.addEventListener('input', showMain);
    // Without such a button, Enter does nothing in a form with two fields.
    form.append(Object.assign(document.createElement('button'), { type: 'submit', hidden: true }));
    const heading = make('h2', '', title);
    heading.id = 'cauldron-dialog-title';
    this.#element.setAttribute('aria-labelledby', heading.id);
    form.append(heading, ...text.map((paragraph) => make('p', '', paragraph)));
    if (quote) form.append(Object.assign(document.createElement('blockquote'), { textContent: quote }));
    if (code) form.append(make('output', 'code', code));
    if (command) form.append(Object.assign(document.createElement('pre'), { className: 'command', textContent: command }));
    const before = this.#fields;
    this.#fields = new Map(fields.map((field) => [field.name, this.#field(field, before.get(field.name), onPaste)]));
    form.append(...[...this.#fields.values()].map(({ element }) => element));
    if (fields.length) form.append(make('p', 'wait', 'Input temporarily disabled'));
    showMain();
    if (problem) form.append(Object.assign(make('p', 'problem', problem), { role: 'alert' }));
    if (progress) form.append(Object.assign(make('p', 'progress', progress), { role: 'status' }));
    const row = make('div', 'buttons');
    row.append(...arranged(buttons, this.#system).map((button) => pressable.get(button)!));
    if (link) {
      const button = this.#button(link, 'link');
      this.#buttons.set(link.id, button);
      row.append(button);
    }
    form.append(row);
    if (note) form.append(make('p', 'note', note));
    if (leavesKeyboard) form.append(make('p', 'note switch', `${this.#system === 'mac' ? SWITCH.mac : SWITCH.others} to switch`));
    form.append(this.#next);
    this.#element.replaceChildren(form);
    this.#lock();
  }

  #field(field: DialogField, before: FieldInput | undefined, onPaste: DialogContent['onPaste']): FieldInput {
    const made = new FieldInput(field, before);
    made.element.addEventListener('paste', (event) => {
      const values = onPaste?.(event.clipboardData?.getData('text') ?? '');
      const known = Object.entries(values ?? {}).filter(([name]) => this.#fields.has(name));
      if (known.length) {
        event.preventDefault();
        for (const [name, value] of known) this.#fields.get(name)!.type(value);
      } else if (field.answersPaste) setTimeout(() => this.#say('paste'));
    });
    return made;
  }

  #button({ id, label, copies, opens, tip }: DialogButton, className: string): HTMLButtonElement {
    const button = make('button', className, label);
    button.type = 'button';
    if (tip) {
      button.dataset.tip = tip;
      button.ariaDescription = tip;
    }
    button.addEventListener('click', () => {
      if (performance.now() - this.#opened < TOO_SOON) return;
      // The browser only allows both as an answer to a click.
      if (copies) void navigator.clipboard.writeText(copies);
      if (opens) window.open(opens, '_blank', 'noopener');
      this.#say(id);
    });
    return button;
  }
}

/** And not somewhere else on the PC, or in another tab. */
const isInThisTab = () => window.top!.document.hasFocus();

const isCancel = ({ id }: DialogButton) => id === 'cancel';

/** As in VS Code's dialogs: the most important button is on the right with *Cancel* next to it, and on Windows on the left. */
function arranged(buttons: readonly DialogButton[], system: string): DialogButton[] {
  if (system === 'windows') return [...buttons];
  const [first, ...others] = buttons;
  return [...others.filter((button) => !isCancel(button)).reverse(), ...others.filter(isCancel), first!];
}
