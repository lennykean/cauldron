// Checks the files of all templates: node templates/check.ts
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

interface Template {
  id: string;
  title: string;
  text: string;
  images: string[];
}

const folder = import.meta.dirname;
const templates: Template[] = JSON.parse(readFileSync(join(folder, 'templates.json'), 'utf8'));
const problems: string[] = [];

for (const { id, images } of templates) {
  const at = join(folder, id);
  if (!existsSync(at)) {
    problems.push(`There is no folder ${id}`);
    continue;
  }
  const files = readdirSync(at, { recursive: true, withFileTypes: true });
  // wci puts everything in the folder into its own program.
  for (const file of files) {
    const path = join(file.parentPath, file.name).slice(folder.length + 1);
    if (['node_modules', 'dist', '.env', '__pycache__', '.venv', '.git', '.DS_Store'].includes(file.name)) problems.push(`${path} is left over`);
    if (file.isSymbolicLink()) problems.push(`${path} is a link`);
  }
  for (const needed of ['.devcontainer/devcontainer.json', '.gitignore', 'README.md']) {
    if (!existsSync(join(at, needed))) problems.push(`${id} has no ${needed}`);
  }
  const found = imagesOf(join(at, '.devcontainer'));
  if (found.join() !== [...images].sort().join()) problems.push(`templates.json says that ${id} uses ${images.join(', ')}, but it is ${found.join(', ')}`);
}

const listed = new Set(templates.map(({ id }) => id));
for (const entry of readdirSync(folder, { withFileTypes: true })) {
  if (entry.isDirectory() && !listed.has(entry.name)) problems.push(`${entry.name} is not in templates.json`);
}
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`${templates.map(({ id }) => id).join(', ')}: fine`);

/** The images that the dev environment starts from. */
function imagesOf(folder: string): string[] {
  const found = new Set<string>();
  for (const name of readdirSync(folder)) {
    const text = readFileSync(join(folder, name), 'utf8');
    const line = basename(name) === 'Dockerfile' ? /^FROM (\S+)/gm : /^\s*"?image"?: "?([^\s",]+)/gm;
    for (const [, image] of text.matchAll(line)) found.add(image!);
  }
  return [...found].sort();
}
