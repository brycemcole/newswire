import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.NEWSWIRE_CLASSIFIER_PROVIDER = 'typesafe, opencode-go';
process.env.TYPESAFE_API_KEY = 'test-only';
process.env.NEWSWIRE_GO_API_KEY = 'test-only';
const { ask, classifierIdentity, classifierProviders, classifierUsage } = await import('../../scripts/monitor/jev.mjs');
const questions = { topic: { criteria: { energy: 'Oil', other: 'Other' }, instructions: 'Choose' } };
const typesafeUrl = 'https://api.typesafe.ai/v1/systemone';
const goUrl = 'https://opencode.ai/inference/go/v1/chat/completions';
const goAnswer = content => Response.json({ model: 'deepseek-v4.1-flash', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] });

test('provider list parses in order, keeps single identities and ignores unknown names', () => {
  assert.deepEqual(classifierProviders('typesafe,opencode-go'), ['typesafe', 'opencode-go']);
  assert.deepEqual(classifierProviders('opencode-go'), ['opencode-go']);
  assert.deepEqual(classifierProviders(''), ['deepseek']);
  assert.deepEqual(classifierProviders('typo'), ['deepseek']);
  assert.deepEqual(classifierProviders('typesafe,typesafe,typo'), ['typesafe']);
  assert.equal(classifierIdentity, 'typesafe:jev-latest>opencode-go:deepseek-v4.1-flash');
});

test('a failing first provider falls through to the next and reports its model', async t => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url);
    if (url === typesafeUrl) return new Response('{}', { status: 402 });
    return goAnswer('{"topic":{"choice":"energy","confidence":0.9}}');
  });
  assert.equal((await ask('Oil production', questions)).topic.choice, 'energy');
  assert.deepEqual(urls, [typesafeUrl, goUrl]);
  assert.equal(classifierUsage()['deepseek-v4.1-flash'], 1);
});

test('a healthy first provider is the only one called', async t => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url);
    return Response.json({ answers: { topic: { choice: 'other', confidence: 0.7 } } });
  });
  assert.equal((await ask('News', questions)).topic.choice, 'other');
  assert.deepEqual(urls, [typesafeUrl]);
});

test('a malformed first answer is never used; the next provider decides', async t => {
  t.mock.method(globalThis, 'fetch', async url => url === typesafeUrl
    ? Response.json({ answers: { topic: { choice: 'invented', confidence: 0.9 } } })
    : goAnswer('{"topic":{"choice":"other","confidence":0.6}}'));
  assert.equal((await ask('News', questions)).topic.choice, 'other');
});

test('when every provider fails the error names each one and nothing is returned; the queue recovers', async t => {
  t.mock.method(globalThis, 'fetch', async url => new Response('{}', { status: url === typesafeUrl ? 402 : 403 }));
  await assert.rejects(ask('Oil', questions), error => {
    assert.match(error.message, /all classifier providers failed/);
    assert.match(error.message, /typesafe: TypeSafe jev-latest 402/);
    assert.match(error.message, /opencode-go: OpenCode Go HTTP 403/);
    return true;
  });
  t.mock.restoreAll();
  t.mock.method(globalThis, 'fetch', async () => Response.json({ answers: { topic: { choice: 'energy', confidence: 0.8 } } }));
  assert.equal((await ask('Oil', questions)).topic.choice, 'energy');
});
