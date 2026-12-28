// The side of measure-chrome.ts that runs in the page's worker. It copies the stores from
// the server to the browser's private file system first.
import { type Images, measure } from './measure.ts';

const say = (text: string) => postMessage({ text });

async function copy(folder: FileSystemDirectoryHandle, name: string): Promise<void> {
  const response = await fetch(`/stores/${name}`);
  const file = await folder.getFileHandle(name, { create: true });
  await response.body!.pipeTo(await file.createWritable());
}

onmessage = async ({ data: { images, stores } }: MessageEvent<{ images: Images; stores: string[] }>) => {
  try {
    const top = await navigator.storage.getDirectory();
    await top.removeEntry('measure', { recursive: true }).catch(() => {});
    const folder = await top.getDirectoryHandle('measure', { create: true });
    await Promise.all(stores.map((name) => copy(folder, name)));
    await measure(folder, images, say);
    await top.removeEntry('measure', { recursive: true });
    postMessage({ text: null });
  } catch (error) {
    postMessage({ error: (error as Error).stack });
  }
};
