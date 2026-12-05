import test from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../lib/index.js';

function fakeExecutor() {
  return {
    describe: () => ({ schemas: [], knownNames: [] }),
    execute: async () => ({ results: [], additionalContexts: [], concluded: true }),
  };
}

function makeCtx(executor) {
  const listeners = new Map();
  let section;
  const ctx = {
    tools: {
      selectExecutor() {
        if (executor === undefined) throw new Error('no executor');
        return executor;
      },
    },
    systemPrompt: {
      getSectionOrder: () => 5000,
      section(value) {
        section = value;
        return () => {};
      },
    },
    on(name, listener) {
      listeners.set(name, listener);
    },
    effect(callback) {
      return callback();
    },
  };
  return { ctx, listeners, section: () => section };
}

test('the payload section is registered after the SDK block', () => {
  const { ctx, section } = makeCtx(fakeExecutor());
  apply(ctx);
  const registered = section();
  assert.ok(registered);
  assert.equal(registered.name, 'tools:ptc-payload');
  assert.equal(registered.order, 5100);
  assert.equal(registered.interpolate, false);
});

test('the section stays silent until the executor is wrapped', () => {
  const executor = fakeExecutor();
  const { ctx, listeners, section } = makeCtx(executor);
  apply(ctx);
  const render = (scope) => section().text({ scope });
  assert.equal(render('agent-scope'), '');
  listeners.get('agent/created')({ agent: { id: 'a' } });
  const text = render('agent-scope');
  assert.match(text, /optional `payload` string/);
  assert.match(text, /__payload/);
  assert.match(text, /Never embed file contents in a template literal/);
});

test('the section is absent without a scope or a resolvable executor', () => {
  const { ctx, section } = makeCtx(undefined);
  apply(ctx);
  assert.equal(section().text({ scope: 'agent-scope' }), '');
  const other = makeCtx(fakeExecutor());
  apply(other.ctx);
  assert.equal(other.section().text({ scope: undefined }), '');
});

test('the pre-step listener continues the waterfall', async () => {
  const { ctx, listeners } = makeCtx(fakeExecutor());
  apply(ctx);
  let continued = false;
  await listeners.get('agent/pre-step')({ agent: { id: 'a' } }, async () => {
    continued = true;
  });
  assert.equal(continued, true);
});
