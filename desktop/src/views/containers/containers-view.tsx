import type { EnvironmentTemplate } from '@cauldron/api-client';
import { fromTemplate, nameFrom, readWish, type Known, type Suggestion } from '@cauldron/shared';
import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react';
import { useHost } from '../../host/host.ts';
import { useLists, useProjects, useRuns } from '../../model/engine.ts';
import { entriesOf, hasNamed, idsOf } from '../../model/entries.ts';
import { markOfItem, statusOfItem, type Item, type Project } from '../../model/items.ts';
import { cloneOffers, describeOffers, imageToLookAt, termToSearch } from '../../model/offers.ts';
import { rowSays } from '../../model/operations.ts';
import { isCommand, isReady } from '../../model/run-options.ts';
import { isCompose } from '../../model/stack.ts';
import { useDetails } from '../../model/use-details.ts';
import { useLook } from '../../model/use-look.ts';
import { useSearch } from '../../model/use-search.ts';
import { useMemory, type Memory } from '../../model/use-memory.ts';
import { SuggestedContext, useKeptSuggestions, type Suggested } from '../../model/use-suggested.ts';
import { useAround } from '../../model/use-start.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import { showMenu, type MenuEntry } from '../../ui/menu.tsx';
import { NoEngine, WaitingForEngine } from '../no-engine.tsx';
import { Operations } from '../operations/operations.tsx';
import { StackPage } from '../run/stack-page.tsx';
import styles from './containers.module.css';
import { Customize, type NewEnvironment } from './customize.tsx';
import { ExampleList } from './example-list.tsx';
import { FootLines, type PutAway } from './foot-lines.tsx';
import { ENTER_KEYS, Facts, FirstOffers, templateEntries } from './first-view.tsx';
import { FolderCopyState, useFolderCopy } from './folder-copy.tsx';
import { NotStarted } from './instead.tsx';
import { List } from './list.tsx';
import { rowId } from './row.tsx';
import { SuggestionList, suggestionId, Working } from './suggestions.tsx';
import { CannotRead, Trouble } from './trouble.tsx';
import { useBeginning, useWays, type Ways } from './use-beginning.ts';
import { useFolds, useOrder } from './use-order.ts';
import { usePicks } from './use-picks.ts';
import { useStack } from './use-stack-page.ts';
import { useUnfolded } from './use-unfolded.ts';
import { WishField } from './wish-field.tsx';

/** What this view knows again when it comes back: passwords that wait for somebody, and what they have read. */
interface Remembered extends PutAway {
  suggested: Suggested;
}

export function ContainersView({ state }: { state?: unknown }) {
  const host = useHost();
  const { status, error } = useLists();
  const found = useProjects();
  const ways = useWays();
  useEffect(() => host.title('Containers'), [host]);
  const memory = useMemory<Remembered>(host, state);
  const suggest = useKeptSuggestions(memory, found?.others.filter((item) => statusOfItem(item) === 'asks').map(({ name }) => name));

  if (status === 'failed') return <NoEngine error={error} />;
  // All lines come at once. If one came later, it would push the others away from under the pointer.
  if (!found || !ways) return <WaitingForEngine />;
  return (
    <SuggestedContext value={suggest}>
      <Everything memory={memory} found={found} ways={ways} />
    </SuggestedContext>
  );
}

const NOTHING_FOUND: readonly never[] = [];

interface EverythingProps {
  memory: Memory<Remembered>;
  found: { projects: Project[]; others: Item[] };
  ways: Ways;
}

function Everything({ memory, found, ways }: EverythingProps) {
  const host = useHost();
  const { place } = host;
  const [showsExamples, setShowsExamples] = useState(false);
  const [text, setText] = useState('');
  /** A chosen source narrows the field to a project name or a Git URL. */
  const [source, setSource] = useState<EnvironmentTemplate | 'clone'>();
  const cloning = source === 'clone';
  const template = cloning ? undefined : source;
  const [editing, setEditing] = useState<{ wish: NewEnvironment; apart: boolean }>();
  /** The line that the arrows have reached. */
  const [reached, setReached] = useState<string>();
  /** The field is for the next project. */
  const empty = useCallback(() => {
    setSource(undefined);
    setText('');
    setReached(undefined);
  }, []);
  const beginning = useBeginning(ways, empty);
  const { attempt, known, takesFolders, run, endRun } = beginning;
  const folds = useFolds(place);
  const stack = useStack(beginning.create, folds.set);
  const folder = useFolderCopy(beginning.create, stack);
  const unfolded = useUnfolded(found.others, run?.name);
  const { containers } = useLists();
  const around = useAround(useDetails(containers));
  const canRun = !!useRuns()?.isSupported;
  const input = useRef<HTMLInputElement>(null);
  // From here on, its row says how far it is.
  const isThere = run?.name !== undefined && found.others.some(({ name }) => name === run.name);
  useEffect(() => {
    if (isThere) endRun();
  }, [isThere, endRun]);

  // What has no files yet is not there yet. What happens to it stands below the field.
  const projects = found.projects.filter(({ name, environment }) => name !== attempt?.project || environment?.volume);
  // Whoever has only opened a terminal still sees how to begin.
  const picks = usePicks([...projects.map(({ name }) => name), ...found.others.map(({ id }) => id)]);
  const isFirst = projects.length === 0 && found.others.every((item) => markOfItem(item)?.kind === 'terminal');
  const searched = source ? '' : text;
  const { entries, sort } = useOrder(entriesOf(projects, found.others, searched, folds.isOpen), place, searched);

  const wishes = useMemo(() => cloning ? cloneOffers(text) : suggestionsFor(text, template, known, isFirst, takesFolders), [text, cloning, template, known, isFirst, takesFolders]);
  const { hint } = wishes;
  const look = useLook(imageToLookAt(wishes.suggestions, text));
  const search = useSearch(termToSearch(wishes.suggestions, look));
  const onHub = search.searching ? NOTHING_FOUND : search.found;
  const suggestions = useMemo(() => describeOffers(wishes.suggestions, text, look, around, onHub), [wishes, text, look, around, onHub]);
  // Whoever types a name means what is there already. What else it could be stands below that.
  const isName = !!searched.trim() && hasNamed(entries, searched);
  const offered = isName ? suggestions.slice(0, 1) : suggestions;
  const offers = offered.map((_, i) => suggestionId(i));
  const rows = source ? [] : idsOf(entries).map(rowId);
  const lines = isName ? [...rows, ...offers] : [...offers, ...rows];
  const isBusy = !!attempt || !!folder.copy || (!!run && !run.failure);
  const onExamples = ways.sources.includes('git') && !isBusy ? () => setShowsExamples(true) : undefined;
  const chosen = isBusy ? undefined : reached !== undefined && lines.includes(reached) ? reached : lines[0];

  const change = (text: string) => {
    setText(text);
    setReached(undefined);
    if (attempt?.failure) beginning.cancel();
    if (run) endRun();
  };
  const begin = (source: EnvironmentTemplate | 'clone' | undefined) => {
    setSource(source);
    change('');
    input.current?.focus();
  };
  const take = ({ wish }: Suggestion, apart: boolean) => {
    if (wish.does === 'chooseFolder') return folder.choose();
    if (wish.does === 'look') return void stack.openRepository(wish);
    if (!template && wish.does === 'create' && 'template' in wish.from && !wish.name) {
      const { template: wanted } = wish.from;
      return begin(known.templates.find(({ id }) => id === wanted));
    }
    beginning.fulfill(wish, { name: template ? nameFrom(text) || undefined : undefined, apart });
    // An address or a name that does not work is worth keeping.
    const isOnItsWay = wish.does === 'create' || (wish.does === 'run' && !wish.asks && canRun && (!isCommand(wish.image) || isReady(wish.image)));
    if (!isOnItsWay) change('');
  };
  const customize = (wish: NewEnvironment, apart: boolean) => {
    setEditing({ wish: template && wish.does === 'create' ? { ...wish, name: nameFrom(text) } : wish, apart });
  };
  const openFolder = (custom: boolean) => custom ? customize({ does: 'chooseFolder' }, false) : folder.choose();
  const chosenProject = entries.find((entry) => entry.project && rowId(entry.id) === chosen);
  const chosenItem = found.others.find(({ id }) => rowId(id) === chosen);
  const move = (by: number) => {
    const next = lines[Math.max(0, Math.min(lines.length - 1, lines.indexOf(chosen ?? '') + by))];
    setReached(next);
    if (next) document.getElementById(next)?.scrollIntoView({ block: 'nearest' });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const { key, metaKey, ctrlKey, shiftKey, currentTarget } = event;
    const line = chosen === undefined ? null : document.getElementById(chosen);
    const isProject = chosenProject?.project !== undefined;
    if (key === 'ArrowDown') move(1);
    else if (key === 'ArrowUp') move(-1);
    // Whatever a click does. So the line decides what that is, and this does not have to know.
    else if (key === 'Enter' && !event.nativeEvent.isComposing) line?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey, ctrlKey }));
    // Whoever stops a clone wants to change something in its address.
    else if (key === 'Escape' && attempt && !attempt.failure) beginning.cancel();
    else if (key === 'Escape' && run && !run.failure) endRun();
    else if (key === 'Escape' && (text || source || attempt)) begin(undefined);
    else if (key === 'Escape' && rows.length > 0) picks.clear();
    else if (key === 'ArrowRight' && isProject && !chosenProject.isOpen && currentTarget.selectionStart === text.length) folds.set(chosenProject.id, true);
    else if (key === 'ArrowLeft' && isProject && chosenProject.isOpen && currentTarget.selectionEnd === 0) folds.set(chosenProject.id, false);
    else if (key === 'ArrowRight' && chosenItem && currentTarget.selectionStart === text.length) unfolded.set(chosenItem, true);
    else if (key === 'ArrowLeft' && chosenItem && currentTarget.selectionEnd === 0) unfolded.set(chosenItem, false);
    else if (line && (key === 'ContextMenu' || (key === 'F10' && shiftKey))) openMenuOf(line);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  /** With the words that are in the field, if they can be the name of an image. */
  const openSearch = () => {
    const words = wishes.suggestions.some(({ wish }) => wish.does === 'search') ? text.trim() : '';
    host.do({ action: 'open', view: 'run', params: words ? { search: words } : {} });
    if (words) change('');
  };
  const write = (image: string) => {
    change(image);
    input.current?.focus();
  };
  const moreEntries = (): MenuEntry[] => [
    ...(takesFolders
      ? [
          { label: 'Open Compose File…', icon: 'image', run: stack.choose } satisfies MenuEntry,
          { label: 'Paste Compose File…', icon: 'edit', run: () => stack.paste('') } satisfies MenuEntry,
          { label: 'Open Folder…', icon: 'files', run: folder.choose } satisfies MenuEntry,
          { label: 'Customize Folder…', icon: 'settings', run: () => customize({ does: 'chooseFolder' }, false) } satisfies MenuEntry,
        ]
      : []),
    { label: 'Pull Image…', icon: 'pull', run: () => host.do({ action: 'open', view: 'pull', params: {} }) },
    ...(onExamples ? [{ label: 'Examples', icon: 'container', run: onExamples } satisfies MenuEntry] : []),
  ];

  if (editing) {
    const { wish, apart } = editing;
    return <Customize wish={wish} onCancel={() => setEditing(undefined)} onCreate={(home, name) => {
      setEditing(undefined);
      if (wish.does === 'chooseFolder') folder.choose(home);
      else beginning.fulfill({ ...wish, name }, { apart, home });
    }} />;
  }

  const field = (
    <WishField
      text={text}
      onChange={change}
      label={cloning ? 'Git URL' : template ? 'Environment name' : 'Open, clone or run'}
      placeholder={cloning ? 'Git URL' : template ? 'Environment name' : isFirst ? 'Image, command or Git URL' : 'Open, clone or run'}
      icon={isFirst ? undefined : 'search'}
      tip={template ? undefined : ENTER_KEYS}
      chosen={chosen}
      onKeyDown={onKeyDown}
      input={input}
    />
  );
  const below = folder.copy ? (
    <FolderCopyState {...folder} copy={folder.copy} />
  ) : attempt?.failure?.files ? (
    <CannotRead files={attempt.failure.files} runsOnly={attempt.options.runsOnly} onAgain={beginning.again} onLeaveOut={beginning.leaveOut} onCancel={beginning.cancel} />
  ) : attempt?.failure ? (
    <Trouble {...attempt.failure} source={attempt.options.from} onAgain={beginning.again} />
  ) : attempt ? (
    <Working {...attempt} onCancel={beginning.cancel} />
  ) : run?.failure ? (
    <NotStarted className={styles.hint} text={run.failure} onRun={(image) => (change(''), beginning.fulfill({ does: 'run', image }))} />
  ) : run ? (
    <Working text={isCommand(run.image) ? 'Looking up image' : `Looking up ${run.image}`} part={undefined} onCancel={endRun} />
  ) : text || source ? (
    <SuggestionList suggestions={offered} hint={entries.length > 0 && !source ? undefined : hint} chosen={chosen} onTake={take} onCustomize={customize} />
  ) : null;

  if (showsExamples) {
    const review = (address: string) => {
      const wish = readWish(address, known).suggestions[0]?.wish;
      if (wish?.does !== 'look') return host.do({ action: 'notify', kind: 'error', text: 'Invalid Compose URL.' });
      setShowsExamples(false);
      setSource(undefined);
      change(address);
      void stack.openRepository(wish);
    };
    return <Examples onLeave={() => setShowsExamples(false)} onReview={review} />;
  }
  if (stack.shown) {
    return (
      <div className={styles.area}>
        <StackPage {...stack.shown} around={around} />
        <Operations saysRow={(operation) => projects.some((project) => rowSays(project, operation))} />
      </div>
    );
  }
  const onPaste = (event: ClipboardEvent) => {
    const pasted = event.clipboardData.getData('text');
    if (cloning || !takesFolders || !isCompose(pasted)) return;
    event.preventDefault();
    event.stopPropagation();
    stack.paste(pasted);
  };
  return (
    <div className={styles.area} onPasteCapture={onPaste} {...(takesFolders ? folder.dropArea : refusesDrops)}>
      {isFirst ? (
        <div className={styles.page}>
          <div className={styles.first}>
            <h1>{cloning ? 'Clone Repository' : 'Get started'}</h1>
            {field}
            {cloning && !attempt && <Button icon="back" onClick={() => begin(undefined)}>Back</Button>}
            {!below && host.canOpenTerminal && <Button icon="terminal" onClick={() => host.do({ action: 'terminal' })}>Open Terminal</Button>}
            <div className={styles.below}>
              {below ?? (
                <FirstOffers
                  onImage={canRun ? write : undefined}
                  onRun={openSearch}
                  onClone={ways.sources.includes('git') ? () => begin('clone') : undefined}
                  onCompose={takesFolders ? { choose: stack.choose, paste: () => stack.paste('') } : undefined}
                  templates={known.templates}
                  onFolder={takesFolders ? openFolder : undefined}
                  onTemplate={begin}
                  onExamples={onExamples}
                />
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className={styles.page}>
          <header className={styles.top}>
            {field}
            <Facts onSort={sort} />
            <span className={styles.tools}>
              {known.templates.length > 0 && (
                <Button look="solid" icon="create" onClick={({ currentTarget }) => showMenu(templateEntries(known.templates, begin), currentTarget)}>
                  Create Environment
                </Button>
              )}
              <Button look="outlined" icon="start" onClick={openSearch}>
                Run…
              </Button>
              <Button look="outlined" icon="map" onClick={() => host.do({ action: 'open', view: 'map', params: {} })}>
                Live Network
              </Button>
              <IconButton icon="more" label="More" onClick={({ currentTarget }) => showMenu(moreEntries(), currentTarget)} />
            </span>
          </header>
          {below && !isName && <div className={styles.below}>{below}</div>}
          {!source && <List entries={entries} chosen={chosen} onFold={folds.set} unfolded={unfolded} isCalm={!text} around={around} onSort={sort} picks={picks} />}
          {below && isName && <div className={styles.below}>{below}</div>}
        </div>
      )}
      {/* Below everything, so that no row moves away from under the pointer when this comes. */}
      {!isFirst && <FootLines containers={containers} details={around.details} memory={memory} onSort={() => sort('processes')} />}
      <Operations saysRow={(operation) => projects.some((project) => rowSays(project, operation))} />
      {folder.isOver && (
        <div className={styles.drop}>
          <strong>Drop a folder or Compose file</strong>
        </div>
      )}
    </div>
  );
}

/** Otherwise the browser would show whatever somebody drops, in place of this page. */
const refusesDrops = {
  onDragOver(event: DragEvent) {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'none';
  },
};

/** What the field offers for a text. In the list, everything that is there has a row already. */
function suggestionsFor(text: string, template: EnvironmentTemplate | undefined, known: Known, isFirst: boolean, takesFolders: boolean): { suggestions: Suggestion[]; hint?: string } {
  if (template) return { suggestions: [{ ...fromTemplate(template), title: `Create Environment ${nameFrom(text) || template.id}`, about: `with ${template.title}` }] };
  if (!text.trim()) return { suggestions: [] };
  const { suggestions, hint } = readWish(text, known);
  if (!takesFolders && suggestions.some(({ wish }) => wish.does === 'chooseFolder')) return { suggestions: [], hint: 'Folders can’t be opened here. Use a Git URL.' };
  return { suggestions: isFirst ? suggestions : suggestions.filter(({ wish }) => wish.does !== 'open'), hint };
}

function openMenuOf(line: HTMLElement): void {
  const { left, bottom } = line.getBoundingClientRect();
  line.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: left + 60, clientY: bottom - 4 }));
}

function Examples({ onLeave, onReview }: { onLeave(): void; onReview(address: string): void }) {
  return (
    <div className={styles.area} onKeyDown={({ key }) => key === 'Escape' && onLeave()}>
      <div className={styles.page}>
        <h1 className={styles.title}>
          <IconButton icon="back" label="Back" autoFocus onClick={onLeave} />
          Docker Awesome Compose
        </h1>
        <ExampleList onReview={onReview} />
      </div>
      <Operations />
    </div>
  );
}
