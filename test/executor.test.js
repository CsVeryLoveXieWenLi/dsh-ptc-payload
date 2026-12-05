import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeRunFailedError } from '@deepseek-ai/dsh-tool-executor-ptc';
import { enrichDecision, wrapExecutor } from '../lib/wrap.js';

const TICK = String.fromCharCode(96);

function makeState() {
  return { wrapped: new WeakSet(), pending: new Map() };
}

function makeExecutor(execute) {
  const seen = [];
  const executor = {
    describe: () => ({
      schemas: [{
        name: 'run_code',
        parameters: {
          type: 'object',
          properties: { code: { type: 'string' }, description: { type: 'string' } },
          required: ['code', 'description'],
        },
      }],
      knownNames: ['run_code'],
    }),
    execute: async (input) => {
      seen.push(input);
      if (execute !== undefined) return execute(input);
      return { results: [], additionalContexts: [], concluded: true };
    },
  };
  return { executor, seen };
}

function runCodeCall(args) {
  return { type: 'tool-call', id: 'call_1', name: 'run_code', arguments: JSON.stringify(args) };
}

test('describe gains the payload parameter', () => {
  const { executor } = makeExecutor();
  assert.equal(wrapExecutor(executor, makeState()), true);
  const described = executor.describe([]);
  assert.equal(described.schemas[0].parameters.properties.payload.type, 'string');
  assert.deepEqual(described.knownNames, ['run_code']);
});

test('a payload call is rewritten before delegation', async () => {
  const { executor, seen } = makeExecutor();
  wrapExecutor(executor, makeState());
  const untouched = { type: 'tool-call', id: 'call_2', name: 'write', arguments: '{"file_path":"a"}' };
  const call = runCodeCall({ code: 'return __payload.length;', description: 'count', payload: 'abcd' });
  await executor.execute({ calls: [call, untouched] });
  assert.equal(seen[0].calls[1], untouched);
  const parsed = JSON.parse(seen[0].calls[0].arguments);
  assert.equal(Object.hasOwn(parsed, 'payload'), false);
  assert.match(parsed.code, /^const __payload = "abcd";\n/);
});

test('calls without payload pass through unchanged', async () => {
  const { executor, seen } = makeExecutor();
  wrapExecutor(executor, makeState());
  const call = runCodeCall({ code: 'return 1;', description: 'plain' });
  await executor.execute({ calls: [call] });
  assert.equal(seen[0].calls[0], call);
});

test('wrapping is idempotent', () => {
  const { executor } = makeExecutor();
  const state = makeState();
  assert.equal(wrapExecutor(executor, state), true);
  assert.equal(wrapExecutor(executor, state), false);
});

test('a settled failure result gains the failing program line', async () => {
  const { executor } = makeExecutor(async () => ({
    results: [{
      callId: 'call_1',
      result: {
        isError: true,
        content: [{ type: 'text', text: 'Error: code run failed (exception): Unterminated template\nFile sandbox: workspace-write.' }],
      },
    }],
    additionalContexts: [],
    concluded: true,
  }));
  wrapExecutor(executor, makeState());
  const program = ['const doc = ' + TICK + '# title', 'still inside'].join('\n');
  const batch = await executor.execute({ calls: [runCodeCall({ code: program, description: 'broken' })] });
  const text = batch.results[0].result.content[0].text;
  assert.match(text, /Syntax error at program line 1: const doc = /);
  assert.match(text, /backtick inside a template literal/);
});

test('a thrown failure keeps its identity and gains the line', async () => {
  const { executor } = makeExecutor(async () => {
    throw new CodeRunFailedError('code run failed (exception): Unterminated template\nFile sandbox: danger-full-access.');
  });
  wrapExecutor(executor, makeState());
  const program = ['const a = 1;', 'const doc = ' + TICK + '# title', 'still inside'].join('\n');
  let caught;
  try {
    await executor.execute({ calls: [runCodeCall({ code: program, description: 'broken' })] });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof CodeRunFailedError);
  assert.equal(caught.code, 'CODE_RUN_FAILED');
  assert.match(caught.message, /Syntax error at program line 2: const doc = /);
});

test('enrichDecision maps payload line offsets back to the program body', async () => {
  const pending = new Map([['call_1', 1]]);
  const decision = {
    kind: 'accept',
    content: [{ type: 'text', text: 'Error: code run failed (exception): Unterminated template' }],
  };
  const exec = {
    name: 'run_code',
    callId: 'call_1',
    arguments: {
      code: 'const __payload = "x";\nconst a = 1;\nconst doc = ' + TICK + '# title',
    },
  };
  const out = await enrichDecision(exec, undefined, decision, pending);
  assert.match(out.content[0].text, /Syntax error at program line 2: const doc = /);
  assert.equal(pending.size, 0);
});

test('enrichDecision leaves other tools and clean results alone', async () => {
  const pending = new Map();
  const decision = { kind: 'accept', content: [{ type: 'text', text: 'ok' }] };
  assert.equal(await enrichDecision({ name: 'write' }, undefined, decision, pending), decision);
  const exec = { name: 'run_code', callId: 'x', arguments: { code: 'return 1;' } };
  const clean = await enrichDecision(exec, undefined, decision, pending);
  assert.equal(clean, decision);
});

test('the plugin exports the loader contract', async () => {
  const mod = await import('../lib/index.js');
  assert.equal(mod.name, 'ptc-payload');
  assert.deepEqual(mod.inject, ['tools', 'systemPrompt']);
  assert.equal(typeof mod.apply, 'function');
  assert.equal(mod.default.apply, mod.apply);
});
