/**
 * Breaks the code on purpose, in one way after the other, and checks that the tests notice:
 * `npm run sabotage`. All of it takes many minutes. With a word at the end, it only does what
 * contains that word: `npm run sabotage -- header`. Works on a copy.
 */

import { spawnSync } from "node:child_process";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { root } from "./lib/images.ts";

/** What is broken, in which file, the original text, and what takes its place. */
const breaks: [what: string, file: string, from: string, to: string][] = [
  ["records do not depend on the one before", "journal.rs", "hasher.update(&chain.to_le_bytes());", ""],
  ["a new snapshot overwrites the old one", "journal.rs", "is_first || RECORDS + size <= self.snapshot", "true || is_first || size == 0"],
  ["there is only one header", "journal.rs", "if generation.is_multiple_of(2) { 0 } else { SECOND_HEADER }", "generation * 0"],
  ["the header comes before the data is safe", "journal.rs", "self.stores.data.fence()?;", ""],
  ["the header comes before the snapshot is safe", "journal.rs", "self.stores.index.fence()?;\n        self.stores.index.write(Header", "self.stores.index.write(Header"],
  ["a new file system can be used before its header is safe", "journal.rs", "if journal.write_snapshot(&table)? != Safety::Safe {", "if journal.write_snapshot(&table)? != Safety::Safe && false {"],
  ["a snapshot does not count if its flush fails", "journal.rs", "Err(_) => Safety::Unknown,", "Err(error) => return Err(error),"],
  ["records reach the disk before their data", "journal.rs", "self.stores.data.hand_over()?;", ""],
  ["a sync after a snapshot does not wait for it", "stored.rs", "self.index_writes.written += 1;", ""],
  ["a damaged record is accepted", "journal.rs", "(checksum(chain, record) == expected).then_some((record, expected))", "Some((record, expected))"],
  ["freed blocks are used again at once", "space.rs", "self.waiting.push((self.round, start, count));", "self.give_back(start, count); if true { return; }"],
  ["the store does not learn that a file is shorter", "stored.rs", "if self.shortened.contains(&node) { self.write_out() } else { Ok(()) }", "let _ = node; Ok(())"],
  ["old data behind the end of a file comes back", "stored.rs", "self.clear_behind_end(node, size, new)?;", ""],
  ["the same, for held blocks", "table.rs", "block[(size % BLOCK) as usize..].fill(0);", "let _ = block;"],
  ["times of writes are never stored", "stored.rs", "self.journal.add(&Update::Attributes { node, changes, links: None });", "let _ = (node, changes);"],
  ["files without a name are kept after a crash", "stored.rs", "filter(|(_, file)| file.header.links == 0)", "filter(|(_, file)| file.header.links == 99)"],
  ["a removed file is deleted while it is in use", "stored.rs", "links == 0 && !self.uses.contains_key(&node)", "links == 0"],
  ["a block of the image is not copied", "stored.rs", "!is_held && len < BLOCK && start < from_image", "false && !is_held && len < BLOCK && start < from_image"],
  ["a name from the image comes back", "stored.rs", "content.image && self.image()?.find(directory, name)?.is_some()", "false && content.image"],
  ["a directory can move into itself", "stored.rs", "if above == moved {", "if above == moved && directory == 0 {"],
  ["a directory forgets where it moved to", "stored.rs", "is_some_and(|moved| moved.parent != directory)", "is_some_and(|moved| moved.parent == 0)"],
  ["a removed directory loses the one above", "stored.rs", "self.begin_use(self.parent(node)?);", ""],
  ["a hole takes away what the image has behind it", "stored.rs", "if places.end < data.image_blocks() {", "if places.end == 0 {"],
  ["a hole leaves data at its start", "stored.rs", "self.clear(node, start, first * BLOCK, now)?;", ""],
  ["a hole loses its blocks", "table.rs", "data.blocks.remove(places.clone(), freed);", "data.blocks.remove(places.clone(), &mut |_| {});"],
  ["what setcap allowed holds for other contents", "stored.rs", "if extended::find(all, CAPABILITY).is_some() {", "if extended::find(all, b\"\").is_some() {"],
  ["a snapshot forgets extended attributes", "table.rs", "each(Update::Extended { node, all });", "let _ = all;"],
  ["a snapshot forgets when a file was created", "update.rs", "created => put_all(out, &[FILE_WITH_BIRTH, node, created as u64]),", "_ => put_all(out, &[FILE, node]),"],
  ["a lost record brings back the next one", "journal.rs", "opened: Some(now),", "opened: None,"],
  ["a write does not say that the storage is full", "stored.rs", "if all - from.left() as u64 > position - start {", "if all == 0 {"],
  ["blocks move into a full storage without a record", "stored.rs", "self.journal.add(&Update::Blocks { node, extent });", "let _ = (node, extent);"],
  ["only some of the held blocks move into a full storage", "stored.rs", "Err(_) => self.space.give_back(extent.block, extent.count),", "Err(_) => self.change_without_record(Update::Blocks { node, extent }),"],
];

/** The same for the page cache. */
const breaksInCache: typeof breaks = [
  ["pages in the queue change", "state.rs", "Some(frame) if frame.status.get() == Status::Queued => {", "Some(frame) if false && frame.status.get() == Status::Queued => {"],
  ["a page in the queue gives way", "frames.rs", "Status::Clean if frame", "Status::Queued | Status::Clean if frame"],
  ["a page gives way before it is written", "frames.rs", "Status::Clean if frame", "Status::Changed | Status::Clean if frame"],
  ["a flush does not wait for what is in front of it", "queue.rs", "first.wrapping_sub(step) as i32 > 0", "first.wrapping_sub(step) as i32 > -1"],
  ["the index is never flushed", "state.rs", "if self.store(number)?.is_unflushed {", "if self.store(number)?.is_unflushed && number % 2 == 0 {"],
  ["a page is not loaded before a part of it changes", "state.rs", "position <= start && end >= start + PAGE as u64", "position <= start"],
];

const copy = `${root}/cache/sabotage`;
rmSync(copy, { recursive: true, force: true });
for (const name of ["Cargo.toml", "Cargo.lock", "crates"]) cpSync(`${root}/${name}`, `${copy}/${name}`, { recursive: true });

const command = ["cargo", "test", "--quiet", "--profile", "quick", "--package", "wci-images", "--package", "wci-disk", "--test", "crash", "--test", "stored", "--test", "full", "--test", "threads"];

/** Runs the tests that should notice. Something that never ends counts as noticed. */
function test(): { passes: boolean; output: string } {
  const limits = ["../tools/limit.ts", "--memory=4000", "--time=600"];
  const { status, stdout, stderr } = spawnSync("sh", ["-c", '. ../tools/env.sh && cd "$0" && exec "$@"', copy, "node", `${root}/${limits[0]}`, ...limits.slice(1), ...command], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 26,
    env: { ...process.env, CARGO_BUILD_JOBS: "3", CARGO_TARGET_DIR: `${root}/target` },
  });
  return { passes: status === 0, output: stdout + stderr };
}

const untouched = test();
if (!untouched.passes) throw new Error(`The tests fail without sabotage:\n${untouched.output}`);

let missed = 0;
const all = [
  ...breaks.map((entry) => ({ folder: "crates/wci-files/src", entry })),
  ...breaksInCache.map((entry) => ({ folder: "crates/wci-disk/src", entry })),
];
const wanted = all.filter(({ entry: [what] }) => what.includes(process.argv[2] ?? ""));
for (const { folder, entry: [what, file, from, to] } of wanted) {
  const place = `${folder}/${file}`;
  const source = readFileSync(`${root}/${place}`, "utf8");
  if (!source.includes(from)) throw new Error(`${file} does not contain this any more: ${from}`);
  writeFileSync(`${copy}/${place}`, source.replace(from, () => to));
  const { passes, output } = test();
  writeFileSync(`${copy}/${place}`, source);
  if (/error(\[E\d+\])?: /.test(output) && !/test failed/.test(output)) throw new Error(`${what}: ${output}`);
  const reason = /panicked at[^\n]*\n([^\n]*)/.exec(output)?.[1] ?? "";
  console.log(`${passes ? "MISSED " : "noticed"}  ${what}${passes ? "" : `: ${reason.slice(0, 90)}`}`);
  if (passes) missed++;
}
rmSync(copy, { recursive: true });
console.log(missed ? `${missed} of ${wanted.length} were missed` : `All ${wanted.length} were noticed`);
process.exit(missed ? 1 : 0);
