import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findStart, insertScript } from '../src/preview-html.ts';

// The script belongs at the |.
const PAGES = [
  '<!doctype html><html><head>|<title>x</title>',
  '<!DOCTYPE html>\n<html lang="en">\n  <head>|\n    <meta charset="utf-8">',
  '<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01//EN" "http://www.w3.org/TR/html4/strict.dtd"><HTML><HEAD profile="a>b">|<title>',
  '\xef\xbb\xbf<!doctype html><head>|</head>',
  '<!doctype html>|<title>no head</title>',
  '<!doctype html><html>|<body>',
  '<!doctype html><html>|<header>not a head</header>',
  '<!-- a comment > --><!doctype html><!-- <head> --><html><!-- x --><head>|',
  '|<p>only a piece',
  '|just text',
  '<html data-x="<head>"><head>|',
  "<html data-x='>'>|<body>",
  '<?xml version="1.0"?><!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><head>|<title>',
  '<!doctype html>|',
  '|',
  '|<',
  '|   ',
];

test('finds the place for a script', () => {
  for (const page of PAGES) assert.equal(findStart(page.replace('|', ''), true), page.indexOf('|'), page);
});

test('waits until the place is certain, and does not wait any longer', () => {
  for (const page of PAGES) {
    const text = page.replace('|', '');
    const place = page.indexOf('|');
    for (let length = 0; length <= text.length; length++) {
      const found = findStart(text.slice(0, length));
      if (found !== null) assert.equal(found, place, `${JSON.stringify(text.slice(0, length))} of ${page}`);
    }
  }
  assert.equal(findStart('<!doctype html><html><head>'), 27);
  assert.equal(findStart('<!doctype html><html><b'), 21);
});

const stream = (text: string, size: number) => new ReadableStream<Uint8Array>({
  start(controller) {
    const bytes = Buffer.from(text, 'latin1');
    for (let i = 0; i < bytes.length; i += size) controller.enqueue(new Uint8Array(bytes.subarray(i, i + size)));
    controller.close();
  },
});
const insert = async (text: string, size: number) =>
  Buffer.from(await new Response(insertScript(stream(text, size), '<s>')).arrayBuffer()).toString('latin1');

test('inserts the script, however the page arrives', async () => {
  for (const page of PAGES.filter((page) => page !== '|')) {
    for (const size of [1, 7, 1000]) assert.equal(await insert(page.replace('|', ''), size), page.replace('|', '<s>'));
  }
  assert.equal(await insert('', 1), '');
  for (const size of [1, 2, 100]) assert.equal(await insert('\xff\xfe<\0h\0', size), '\xff\xfe<\0h\0');
  const endless = `<!--${'x'.repeat(200_000)}`;
  assert.equal(await insert(endless, 1000), `<s>${endless}`);
});

test('is fast with a large page', async () => {
  const page = `<!doctype html><html><head>${'x'.repeat(50 << 20)}`;
  const start = performance.now();
  assert.equal((await insert(page, 65536)).length, page.length + 3);
  assert.ok(performance.now() - start < 5000);
});
