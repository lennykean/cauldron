import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CauldronClient, jsonResponse, streamOf, type ApiRequest, type LoginQuestion } from '../src/index.ts';

/** Answers every request with `answer`, and notes what was asked. */
function clientWith(answer: unknown) {
  const requests: string[] = [];
  const { logins } = new CauldronClient({
    async request({ method, path, body }: ApiRequest) {
      requests.push([method, path, body].filter(Boolean).join(' '));
      if (typeof answer !== 'string') return jsonResponse(200, answer);
      return { status: 200, headers: {}, body: streamOf(new TextEncoder().encode(answer)) };
    },
  });
  return { logins, requests };
}

const shop = { id: '7f/3a', name: 'shop' };

test('sends what docs/docker-api.md describes', async () => {
  const { logins, requests } = clientWith({ problem: null });
  await logins.add({ kind: 'git', site: 'github.com', name: 'ada', secret: 's' });
  await logins.addVariables('A=1');
  await logins.allow('1', shop, { at: 'github.com/acme/shop', mayWrite: true });
  await logins.forbid('1', shop);
  await logins.remove('1/2');
  await logins.answer('5', { allow: 'once', login: '1' });
  await logins.askAgain(shop);
  assert.deepEqual(requests, [
    'POST /cauldron/v1/logins {"kind":"git","site":"github.com","name":"ada","secret":"s"}',
    'POST /cauldron/v1/logins/variables {"text":"A=1"}',
    'POST /cauldron/v1/logins/1/allow {"project":"7f/3a","at":"github.com/acme/shop","mayWrite":true}',
    'POST /cauldron/v1/logins/1/forbid {"project":"7f/3a"}',
    'DELETE /cauldron/v1/logins/1%2F2',
    'POST /cauldron/v1/logins/questions/5 {"allow":"once","login":"1"}',
    'DELETE /cauldron/v1/logins/refusals/7f%2F3a',
  ]);
});

test('says why a new login does not work', async () => {
  const signIn = { account: 'ada', secret: 's' };
  assert.equal(await clientWith({ problem: 'refused' }).logins.answer('5', { allow: 'project', signIn }), 'refused');
  assert.equal(await clientWith({ problem: null }).logins.answer('5', { allow: 'project', signIn }), null);
});

test('follows the questions', async () => {
  const { logins, requests } = clientWith('[]\n[{"id":"5"}]\n');
  const seen: LoginQuestion[][] = [];
  for await (const questions of await logins.followQuestions()) seen.push(questions);
  assert.deepEqual(seen.map((questions) => questions.map(({ id }) => id)), [[], ['5']]);
  assert.deepEqual(requests, ['GET /cauldron/v1/logins/questions?stream=1']);
});
