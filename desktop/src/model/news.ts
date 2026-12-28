// What a screen reader says while a project is made. Everybody else sees it in the rows, which change so often that
// nobody could listen to all of it.

import { plural } from './format.ts';
import { isUnderWay, statusOfItem, type Project } from './items.ts';
import { failureOf } from './making.ts';

/** What has happened between two pictures of a project, as sentences. */
export function newsOf(before: Project, after: Project): string[] {
  const news: string[] = [];
  for (const item of after.items) {
    const { name, plan } = item;
    const last = before.items.find((other) => other.name === name && other.group === item.group);
    const missing = plan?.problem?.missing?.file;
    if (missing && last?.plan?.problem?.missing?.file !== missing) news.push(`${after.name} needs ${missing}.`);
    if (!plan || !last) continue;
    if (/^Built in /.test(plan.line ?? '') && plan.line !== last.plan?.line) news.push(`${name} is built.`);
    if (plan.state === 'failed' && last.plan?.state !== 'failed') news.push(`${name} failed: ${failureOf(plan).words}.`);
  }
  if (isUnderWay(before) && !isUnderWay(after) && after.items.every((item) => ['running', 'healthy'].includes(statusOfItem(item)))) {
    const { took } = after.environment ?? {};
    news.push(took ? `${after.name} is running, after ${plural(Math.round(took / 1000), 'second')}.` : `${after.name} is running.`);
  }
  // Several containers can need the same file.
  return [...new Set(news)];
}
