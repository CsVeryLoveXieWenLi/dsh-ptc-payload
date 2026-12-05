import test from 'node:test';
import assert from 'node:assert/strict';
import { stripTypeScriptTypes } from 'node:module';
import {
  enrichFailure,
  locateSyntaxError,
  rewriteCall,
  withPayloadParameter,
} from '../lib/payload.js';

const AsyncFunction = (async () => {}).constructor;
const TICK = String.fromCharCode(96);

test('rewriteCall ignores calls without a payload', () => {
  const call = { type: 'tool-call', id: 'c1', name: 'run_code', arguments: JSON.stringify({ code: 'return 1', description: 'x' }) };
  assert.equal(rewriteCall(call), undefined);
  assert.equal(rewriteCall({ ...call, name: 'write' }), undefined);
  assert.equal(rewriteCall({ ...call, arguments: 'not json' }), undefined);
  assert.equal(rewriteCall({ ...call, arguments: JSON.stringify({ code: 'return 1', payload: 42 }) }), undefined);
  assert.equal(rewriteCall(null), undefined);
});

test('rewriteCall moves payload into a literal and drops the argument', () => {
  const call = { type: 'tool-call', id: 'c1', name: 'run_code', arguments: JSON.stringify({ code: 'return 1', description: 'keep', payload: 'hello' }) };
  const rewritten = rewriteCall(call);
  assert.ok(rewritten);
  assert.equal(rewritten.lineOffset, 1);
  assert.equal(rewritten.payloadBytes, 5);
  const parsed = JSON.parse(rewritten.call.arguments);
  assert.equal(Object.hasOwn(parsed, 'payload'), false);
  assert.equal(parsed.description, 'keep');
  assert.match(parsed.code, /^const __payload = "hello";\n/);
  assert.equal(rewritten.call.id, 'c1');
  assert.equal(call.arguments.includes('payload'), true, 'input call is not mutated');
});

test('payload text survives without any source escaping', async () => {
  const payload = ['line ' + TICK + 'code' + TICK + ' and ${expr}', 'quote "double" and \u0001 apostrophe', '', 'CRLF' ].join('\r\n') + '\\path\\to\\file';
  const program = 'return await tools.write({ file_path: "doc.md", content: __payload })';
  const call = { type: 'tool-call', id: 'c1', name: 'run_code', arguments: JSON.stringify({ code: program, description: 'write', payload }) };
  const rewritten = rewriteCall(call);
  assert.ok(rewritten);
  assert.doesNotThrow(() => stripTypeScriptTypes('async function f() {\n' + rewritten.program + '\n}'));
  const captured = [];
  const tools = { write: async (args) => { captured.push(args); return { ok: true }; } };
  const returned = await new AsyncFunction('tools', rewritten.program)(tools);
  assert.deepEqual(returned, { ok: true });
  assert.equal(captured[0].content, payload);
  assert.equal(captured[0].file_path, 'doc.md');
});

test('a payload program keeps ordinary code working', async () => {
  const code = 'const n = 1 + 1; return { n, len: __payload.length };';
  const call = { type: 'tool-call', id: 'c1', name: 'run_code', arguments: JSON.stringify({ code, description: 'x', payload: 'abcd' }) };
  const rewritten = rewriteCall(call);
  const value = await new AsyncFunction(rewritten.program)();
  assert.deepEqual(value, { n: 2, len: 4 });
});

test('withPayloadParameter adds the parameter without mutating input', () => {
  const schema = { name: 'run_code', description: 'd', parameters: { type: 'object', properties: { code: { type: 'string' }, description: { type: 'string' } }, required: ['code', 'description'] } };
  const patched = withPayloadParameter(schema);
  assert.notEqual(patched, schema);
  assert.equal(Object.hasOwn(schema.parameters.properties, 'payload'), false);
  assert.equal(patched.parameters.properties.payload.type, 'string');
  assert.equal(typeof patched.parameters.properties.payload.description, 'string');
  assert.deepEqual(patched.parameters.required, ['code', 'description']);
  assert.equal(withPayloadParameter(patched), patched, 'idempotent');
});

test('withPayloadParameter leaves other tools and malformed schemas alone', () => {
  const other = { name: 'write', parameters: { type: 'object', properties: {} } };
  assert.equal(withPayloadParameter(other), other);
  const malformed = { name: 'run_code' };
  assert.equal(withPayloadParameter(malformed), malformed);
  assert.equal(withPayloadParameter(null), null);
});

test('locateSyntaxError maps the wrapper offset back to the program line', () => {
  const program = ['const a = 1;', 'const doc = ' + TICK + '# title', 'still inside'].join('\n');
  const located = locateSyntaxError(program);
  assert.ok(located);
  assert.equal(located.message, 'Unterminated template');
  assert.equal(located.line, 2);
  assert.equal(located.text, 'const doc = ' + TICK + '# title');
});

test('locateSyntaxError honours a prepended-line offset', () => {
  const body = ['const doc = ' + TICK + '# title', 'still inside'].join('\n');
  const program = 'const __payload = "x";\n' + body;
  const located = locateSyntaxError(program, 1);
  assert.ok(located);
  assert.equal(located.line, 1);
});

test('locateSyntaxError returns undefined for a valid program', () => {
  assert.equal(locateSyntaxError('const a = 1;\nreturn a;'), undefined);
});

test('enrichFailure appends the failing line and a hint', () => {
  const program = ['const a = 1;', 'const doc = ' + TICK + '# title', 'still inside'].join('\n');
  const error = new Error('code run failed (exception): Unterminated template\nFile sandbox: danger-full-access.');
  error.name = 'CodeRunFailedError';
  const out = enrichFailure(error, [{ program, lineOffset: 0 }]);
  assert.equal(out, error);
  assert.match(out.message, /Syntax error at program line 2: const doc = /);
  assert.match(out.message, /backtick inside a template literal/);
  assert.match(out.message, /File sandbox: danger-full-access/);
});

test('enrichFailure leaves unrelated and mismatched failures alone', () => {
  const error = new Error('code run failed (exception): TypeError: boom');
  assert.equal(enrichFailure(error, [{ program: 'const a = 1;' }]), error);
  assert.equal(error.message, 'code run failed (exception): TypeError: boom');
  const syntax = new Error('code run failed (exception): Expected a semicolon');
  assert.equal(enrichFailure(syntax, [{ program: 'const a = 1;' }]), syntax);
  assert.equal(syntax.message, 'code run failed (exception): Expected a semicolon');
});

test('enrichFailure does not double-append', () => {
  const program = ['const doc = ' + TICK + '# title'].join('\n');
  const error = new Error('code run failed (exception): Unterminated template\nSyntax error at program line 1: x');
  const out = enrichFailure(error, [{ program, lineOffset: 0 }]);
  assert.equal(out.message.match(/Syntax error at program line/g).length, 1);
});

test('enrichContent replaces only the failing text block', async () => {
  const { enrichContent } = await import('../lib/payload.js');
  const program = ['const a = 1;', 'const doc = ' + TICK + '# title'].join('\n');
  const content = [
    { type: 'text', text: 'Error: code run failed (exception): Unterminated template' },
    { type: 'image', attachmentId: 'x' },
  ];
  const next = enrichContent(content, { program, lineOffset: 0 });
  assert.ok(next);
  assert.match(next[0].text, /Syntax error at program line 2/);
  assert.equal(next[1], content[1], 'non-text blocks are preserved by identity');
  assert.equal(content[0].text, 'Error: code run failed (exception): Unterminated template');
  assert.equal(enrichContent([{ type: 'text', text: 'ok' }], { program, lineOffset: 0 }), undefined);
});

test('large payloads and Unicode separators survive byte-for-byte', async () => {
  const line = 'Row ' + TICK + 'x' + TICK + ' ${y} "z" \\ end';
  const payload = Array.from({ length: 2000 }, (_, i) => line + ' ' + i).join('\n') + '\u2028\u2029 tail';
  const call = { type: 'tool-call', id: 'big', name: 'run_code', arguments: JSON.stringify({ code: 'return __payload;', description: 'big', payload }) };
  const rewritten = rewriteCall(call);
  assert.ok(rewritten);
  assert.ok(rewritten.payloadBytes > 50000);
  const value = await new AsyncFunction(rewritten.program)();
  assert.equal(value, payload);
});
