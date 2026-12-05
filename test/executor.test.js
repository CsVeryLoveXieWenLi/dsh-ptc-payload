import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeRunFailedError, PtcExecutor } from '@deepseek-ai/dsh-tool-executor-ptc';
import { definePayloadExecutor } from '../lib/executor.js';

const PayloadPtcExecutor = definePayloadExecutor(PtcExecutor);

const TICK = String.fromCharCode(96);

function runCodeCall(args) {
  return { type: 'tool-call', id: 'call_1', name: 'run_code', arguments: JSON.stringify(args) };
}

test('execute rewrites payload calls before delegating', async () => {
  const original = PtcExecutor.prototype.execute;
  let seen;
  PtcExecutor.prototype.execute = async function (input) {
    seen = input;
    return { results: [], additionalContexts: [], concluded: true };
  };
  try {
    const executor = Object.create(PayloadPtcExecutor.prototype);
    const call = runCodeCall({ code: 'return __payload.length;', description: 'count', payload: 'abcd' });
    const untouched = { type: 'tool-call', id: 'call_2', name: 'write', arguments: '{"file_path":"a"}' };
    const out = await PayloadPtcExecutor.prototype.execute.call(executor, { calls: [call, untouched] });
    assert.deepEqual(out, { results: [], additionalContexts: [], concluded: true });
    assert.equal(seen.calls.length, 2);
    assert.equal(seen.calls[1], untouched, 'non run_code calls pass through untouched');
    const parsed = JSON.parse(seen.calls[0].arguments);
    assert.equal(Object.hasOwn(parsed, 'payload'), false);
    assert.match(parsed.code, /^const __payload = "abcd";\n/);
  } finally {
    PtcExecutor.prototype.execute = original;
  }
});

test('execute leaves calls without payload alone', async () => {
  const original = PtcExecutor.prototype.execute;
  let seen;
  PtcExecutor.prototype.execute = async function (input) {
    seen = input;
    return { results: [], additionalContexts: [], concluded: true };
  };
  try {
    const executor = Object.create(PayloadPtcExecutor.prototype);
    const call = runCodeCall({ code: 'return 1;', description: 'plain' });
    await PayloadPtcExecutor.prototype.execute.call(executor, { calls: [call] });
    assert.equal(seen.calls[0], call, 'the original call object is preserved');
  } finally {
    PtcExecutor.prototype.execute = original;
  }
});

test('a real CodeRunFailedError gains the failing program line', async () => {
  const original = PtcExecutor.prototype.execute;
  const program = ['const a = 1;', 'const doc = ' + TICK + '# title', 'still inside'].join('\n');
  PtcExecutor.prototype.execute = async function () {
    throw new CodeRunFailedError('code run failed (exception): Unterminated template\nFile sandbox: danger-full-access.');
  };
  try {
    const executor = Object.create(PayloadPtcExecutor.prototype);
    const call = runCodeCall({ code: program, description: 'broken' });
    let caught;
    try {
      await PayloadPtcExecutor.prototype.execute.call(executor, { calls: [call] });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof CodeRunFailedError, 'error identity is preserved');
    assert.equal(caught.code, 'CODE_RUN_FAILED');
    assert.match(caught.message, /Syntax error at program line 2: const doc = /);
    assert.match(caught.message, /backtick inside a template literal/);
    assert.match(caught.message, /File sandbox: danger-full-access/);
  } finally {
    PtcExecutor.prototype.execute = original;
  }
});

test('the plugin exports the loader contract', async () => {
  const mod = await import('../lib/index.js');
  assert.equal(mod.name, 'ptc-payload');
  assert.deepEqual(mod.inject, ['tools', 'systemPrompt', 'ptcRuntime']);
  assert.equal(typeof mod.apply, 'function');
  assert.equal(mod.default.apply, mod.apply);
});

test('apply reports a missing host installation instead of crashing obscurely', async () => {
  const mod = await import('../lib/index.js');
  const saved = process.argv.slice();
  process.argv[0] = 'C:\\definitely-missing\\node.exe';
  process.argv[1] = 'C:\\definitely-missing\\bin.js';
  try {
    assert.throws(
      () => mod.apply({ tools: { setExecutor() {} }, on() {} }, {}),
      /cannot resolve @deepseek-ai\/dsh-tool-executor-ptc/,
    );
  } finally {
    process.argv.length = 0;
    process.argv.push(...saved);
  }
});

test('the factory builds a subclass of the supplied base', () => {
  class Base {}
  const Derived = definePayloadExecutor(Base);
  assert.equal(Object.getPrototypeOf(Derived), Base);
});

test('a settled failure result gains the failing program line', async () => {
  const original = PtcExecutor.prototype.execute;
  PtcExecutor.prototype.execute = async () => ({
    results: [{
      callId: 'call_1',
      result: {
        isError: true,
        content: [{ type: 'text', text: 'Error: code run failed (exception): Unterminated template\nFile sandbox: workspace-write.' }],
      },
    }],
    additionalContexts: [],
    concluded: true,
  });
  try {
    const executor = Object.create(PayloadPtcExecutor.prototype);
    const program = ['const doc = ' + TICK + '# title', 'still inside'].join('\n');
    const call = runCodeCall({ code: program, description: 'broken' });
    const batch = await PayloadPtcExecutor.prototype.execute.call(executor, { calls: [call] });
    const text = batch.results[0].result.content[0].text;
    assert.match(text, /Syntax error at program line 1: const doc = /);
    assert.match(text, /File sandbox: workspace-write/);
    assert.match(text, /backtick inside a template literal/);
  } finally {
    PtcExecutor.prototype.execute = original;
  }
});

test('payload programs report line numbers inside the program body', async () => {
  const original = PtcExecutor.prototype.execute;
  PtcExecutor.prototype.execute = async () => ({
    results: [{
      callId: 'call_1',
      result: {
        isError: true,
        content: [{ type: 'text', text: 'Error: code run failed (exception): Unterminated template\nFile sandbox: workspace-write.' }],
      },
    }],
    additionalContexts: [],
    concluded: true,
  });
  try {
    const executor = Object.create(PayloadPtcExecutor.prototype);
    const program = ['const a = 1;', 'const doc = ' + TICK + '# title', 'still inside'].join('\n');
    const call = runCodeCall({ code: program, description: 'broken', payload: 'unused' });
    const batch = await PayloadPtcExecutor.prototype.execute.call(executor, { calls: [call] });
    const text = batch.results[0].result.content[0].text;
    assert.match(text, /Syntax error at program line 2: const doc = /);
    assert.doesNotMatch(text, /program line 3/);
  } finally {
    PtcExecutor.prototype.execute = original;
  }
});
