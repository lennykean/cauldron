// Says when the browser gives this page little more space, before programs cannot save any more, and as long as it has not
// promised to keep what is there.

import * as vscode from 'vscode';
import type { CauldronClient } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import { showError } from './messages.ts';
import type { DiskRoom } from '../../../server/free-space.ts';
import { checkSize, DELETED, deletionWarning, diskLimitGB, freeOf, isDeletionNear, isFull, isInDanger, isOwnLimit, NOT_KEPT, noticeFor, readSize, roomOf, type Room, savedAgain, sizeOf, type Space, warningFor } from './room-words.ts';

/** A large image can fill a disk within a minute. */
const LOOK_EVERY = 15_000;
/** What people have been told is remembered until there is enough room again for so long. */
const FORGET_AFTER = 10 * 60_000;
const WARNED_OF = 'cauldron.warnedOfRoom';
const WORSE: Room[] = ['enough', 'little', 'almostNone'];
/** The first look only starts to measure. */
const FIRST_LOOK = 5000;
const LARGER = 'Resize…';
const SAVE = 'Backup and restore…';
const SAVE_AGAIN = 'Save Again';
const TOLD_NEAR = 'cauldron.toldDeletionIsNear';
/** How often to ask whether the disk of the PC is almost full, in milliseconds. Chrome looks every 30 minutes. */
const DISK_EVERY = 60_000;
const TOLD_DELETION = 'cauldron.toldDeletion';

export class RoomWatch implements vscode.Disposable {
  readonly #cauldron: CauldronClient;
  readonly #memory: vscode.Memento;
  readonly #item = vscode.window.createStatusBarItem('cauldron.space', vscode.StatusBarAlignment.Left);
  readonly #keepItem = vscode.window.createStatusBarItem('cauldron.keep', vscode.StatusBarAlignment.Left);
  readonly #placeItem = vscode.window.createStatusBarItem('cauldron.place', vscode.StatusBarAlignment.Left);
  readonly #commands: vscode.Disposable[];
  #timer: ReturnType<typeof setTimeout>;
  #room: Room = 'enough';
  #lastLittle = 0;
  /** What this window has said about the place of its files. */
  #notice: string | undefined;
  /** The one that this window has dealt with. */
  #deletion: number | undefined;
  /** Why the page needs a bookmark. */
  #notKept = NOT_KEPT;
  #isClosed = false;
  /** When this has last asked for the disk of the PC. */
  #askedForDisk = 0;

  constructor(cauldron: CauldronClient, memory: vscode.Memento) {
    this.#cauldron = cauldron;
    this.#memory = memory;
    this.#item.name = 'Space';
    this.#item.command = 'cauldron.freeSpace';
    this.#keepItem.name = 'Bookmark';
    this.#showNear(null);
    this.#keepItem.command = 'cauldron.explainKeeping';
    this.#placeItem.name = 'Private Window';
    this.#placeItem.command = 'cauldron.explainPlace';
    this.#commands = [
      vscode.commands.registerCommand('cauldron.explainPlace', () => this.#notice && vscode.window.showWarningMessage(this.#notice)),
      vscode.commands.registerCommand('cauldron.freeSpace', () => vscode.commands.executeCommand('cauldron.show', { view: 'space', params: { all: true } })),
      vscode.commands.registerCommand('cauldron.resizeDisk', () => this.#resize()),
      vscode.commands.registerCommand('cauldron.explainKeeping', () => this.#explainKeeping()),
      vscode.commands.registerCommand('cauldron.saveEverything', () => this.#saveEverything()),
    ];
    this.#timer = setTimeout(() => void this.#look(), FIRST_LOOK);
  }

  dispose(): void {
    this.#isClosed = true;
    clearTimeout(this.#timer);
    this.#item.dispose();
    this.#keepItem.dispose();
    this.#placeItem.dispose();
    for (const command of this.#commands) command.dispose();
  }

  async #look(): Promise<void> {
    // An engine without these numbers, or one that is just starting.
    const space = await this.#cauldron.machine().then(({ space }) => space, () => undefined);
    if (this.#isClosed) return;
    if (space) this.#show(space);
    this.#timer = setTimeout(() => void this.#look(), LOOK_EVERY);
  }

  #show(space: Space): void {
    const before = this.#room;
    this.#room = roomOf(space, before);
    if (this.#room === 'enough') {
      this.#item.hide();
    } else {
      this.#item.text = `$(warning) ${isFull(space) ? 'Disk full' : `${sizeOf(freeOf(space))} left`}`;
      this.#item.tooltip = warningFor(space);
      this.#item.backgroundColor = new vscode.ThemeColor(this.#room === 'almostNone' ? 'statusBarItem.errorBackground' : 'statusBarItem.warningBackground');
      this.#item.show();
    }
    this.#showPlace(space);
    if (space.deletion) void this.#showDeletion(space.deletion);
    // No message: it would lie over what somebody works with. The tooltip says it in full, and a click here. No other view repeats it.
    if (isInDanger(space)) this.#keepItem.show();
    else this.#keepItem.hide();
    // Other windows show it at the bottom.
    if (!vscode.window.state.focused) {
      if (this.#room !== 'enough') this.#room = before;
      return;
    }
    if (isInDanger(space)) void this.#lookAtDisk();
    // Also after the page was loaded again, nobody needs to hear the same once more.
    const warnedOf = this.#memory.get<Room>(WARNED_OF, 'enough');
    if (this.#room !== 'enough') this.#lastLittle = Date.now();
    if (WORSE.indexOf(this.#room) > WORSE.indexOf(warnedOf)) {
      void this.#memory.update(WARNED_OF, this.#room);
      void this.#warn(space);
    } else if (this.#room === 'enough' && warnedOf !== 'enough' && Date.now() - this.#lastLittle > FORGET_AFTER) {
      void this.#memory.update(WARNED_OF, 'enough');
    }
  }

  /** The browser says nothing about the disk of the PC, and deletes everything when that is almost full. */
  async #lookAtDisk(): Promise<void> {
    if (Date.now() - this.#askedForDisk < DISK_EVERY) return;
    this.#askedForDisk = Date.now();
    const disk = await vscode.commands.executeCommand<DiskRoom | null>('_cauldron.roomOnDisk');
    if (!disk || this.#isClosed) return;
    const before = this.#memory.get(TOLD_NEAR, false);
    const isNear = isDeletionNear(disk, before);
    this.#showNear(isNear ? deletionWarning(disk) : null);
    if (isNear === before) return;
    await this.#memory.update(TOLD_NEAR, isNear);
    // This one may lie over something: it comes once, and there is little time.
    if (isNear) await this.#explainKeeping();
  }

  /** What the item for the bookmark says. `warning` if the browser could soon delete everything. */
  #showNear(warning: string | null): void {
    this.#notKept = warning ?? NOT_KEPT;
    this.#keepItem.text = warning ? '$(warning) Disk almost full: your work could be deleted' : '$(bookmark) Bookmark this page to keep your work';
    this.#keepItem.tooltip = this.#notKept;
    this.#keepItem.backgroundColor = warning ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
  }

  #showPlace(space: Space): void {
    const notice = noticeFor(space);
    if (!notice) return this.#placeItem.hide();
    this.#placeItem.text = `$(warning) ${notice.label}`;
    this.#placeItem.tooltip = notice.text;
    this.#placeItem.backgroundColor = space.deletion?.saved === null ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
    this.#placeItem.show();
    if (this.#notice === notice.text || !vscode.window.state.focused) return;
    this.#notice = notice.text;
    // `#showDeletion` says this itself, with something to do about it.
    if (!space.deletion) void vscode.window.showWarningMessage(notice.text);
  }

  /**
   * What the browser has deleted on its own is saved again as far as anybody has it open. If somebody has deleted it in the
   * browser's settings, they may want it to be gone, so then this only asks.
   */
  async #showDeletion({ at, saved }: NonNullable<Space['deletion']>): Promise<void> {
    if (saved) {
      if (!vscode.window.state.focused || this.#memory.get(TOLD_DELETION) === at) return;
      await this.#memory.update(TOLD_DELETION, at);
      if (await vscode.window.showErrorMessage(savedAgain(saved), SAVE)) await this.#saveEverything();
      return;
    }
    if (this.#deletion === at) return;
    this.#deletion = at;
    const byPerson = await vscode.commands.executeCommand<boolean>('_cauldron.wasDeletedByPerson');
    let words = DELETED.text;
    for (let isAsked = byPerson; ; isAsked = true) {
      if (isAsked && !(await vscode.window.showErrorMessage(words, SAVE_AGAIN))) return;
      try {
        return this.#show(await this.#cauldron.saveAgain());
      } catch (error) {
        words = `${DELETED.text} The last try failed: ${messageOf(error).replace(/\.*$/, '.')}`;
      }
    }
  }

  async #explainKeeping(): Promise<void> {
    if (await vscode.window.showWarningMessage(this.#notKept, SAVE)) await this.#saveEverything();
  }

  async #saveEverything(): Promise<void> {
    const detail = 'Cauldron closes and all containers stop.';
    if (!(await vscode.window.showInformationMessage('Backup and restore', { modal: true, detail }, 'Stop and Continue'))) return;
    await vscode.commands.executeCommand('_editor.confirmBeforeClose', false);
    try {
      await vscode.commands.executeCommand('_cauldron.openFilePage');
    } catch (error) {
      showError(`Cannot open backup and restore: ${messageOf(error)}`);
    }
  }

  async #warn(space: Space): Promise<void> {
    const show = this.#room === 'almostNone' ? vscode.window.showErrorMessage : vscode.window.showWarningMessage;
    const answer = await show(warningFor(space), 'Free Space', ...(isOwnLimit(space) ? [LARGER] : []));
    if (answer === LARGER) await this.#resize();
    else if (answer) await vscode.commands.executeCommand('cauldron.freeSpace');
  }

  /** No data moves, so this is over at once. */
  async #resize(): Promise<void> {
    try {
      const { space } = await this.#cauldron.machine();
      if (space?.size === undefined) return void vscode.window.showInformationMessage('Disk size unavailable.');
      const text = await vscode.window.showInputBox({
        title: space.configured === false ? 'Set disk limit' : 'Resize Disk',
        prompt: `Size in GB, ${sizeOf(space.used)} in use`,
        value: diskLimitGB(space),
        validateInput(text) {
          const { problem, note } = checkSize(text, space);
          return problem ?? (note && { message: note, severity: vscode.InputBoxValidationSeverity.Info });
        },
      });
      if (text === undefined) return;
      this.#show(await this.#cauldron.resizeDisk(readSize(text)!));
    } catch (error) {
      showError(`Cannot resize the disk: ${messageOf(error)}`);
    }
  }
}
