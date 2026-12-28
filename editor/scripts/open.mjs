// Opens the editor with the fake container in a window of Chrome for Testing, to look at it by hand. Settings are kept in the project's cache.
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import { chromePath, testExtensionDir, workDir } from './paths.mjs';

const browser = await puppeteer.launch({
	executablePath: await chromePath(), headless: false, pipe: true, enableExtensions: true, defaultViewport: null,
	userDataDir: path.join(workDir, 'profile'), args: ['--no-first-run', '--no-default-browser-check'],
	ignoreDefaultArgs: ['--enable-automation'],
});
const { id } = await browser.installExtension(testExtensionDir);
const [page] = await browser.pages();
await page.goto(`chrome-extension://${id}/page.html`);
console.log('The editor is open. Close the window to stop.');
await new Promise(resolve => browser.on('disconnected', resolve));
