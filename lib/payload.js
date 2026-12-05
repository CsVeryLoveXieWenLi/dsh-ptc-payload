/**
 * Pure helpers behind the `payload` side channel for PTC `run_code`.
 *
 * The model passes long text as a JSON string argument; this module turns that
 * pair into one program whose first line binds `__payload` to a JSON string
 * literal. The text therefore travels as data and never passes through the
 * program's source syntax, so backticks, quotes and `${` need no escaping.
 *
 * @module dsh-ptc-payload/payload
 */

import { stripTypeScriptTypes } from 'node:module';

/** Name of the reserved PTC transport this plugin augments. */
export const RUN_CODE = 'run_code';

/** Wrapper the runtime puts around a function-body program before type stripping. */
const STRIP_PREFIX = 'async function __dsh_program__() {\n';

/** Runtime messages that mean the program never compiled. */
const SYNTAX_ERROR = /^(?:Expected\b|Unterminated template|Unterminated string|Expression expected|Invalid or unexpected token|Unexpected token|.*unicode escape|.*not supported in strip-only mode|The left-hand side of an assignment expression)/;

/** Description shown on the generated schema parameter. */
const PAYLOAD_DESCRIPTION = [
  'Optional long text the program reads as __payload.',
  'It travels as data, never as program source, so backticks, quotes and',
  'dollar-brace sequences need no escaping. Use it for documents, templates',
  'and scripts instead of embedding them in a template literal.'
].join(' ');

/**
 * Move a payload argument into the program as a safe string literal.
 *
 * @param {{ name?: string, arguments?: string }} call - one raw model tool call.
 * @returns {{ call: object, program: string, lineOffset: number, payloadBytes: number } | undefined}
 *   the rewritten call, or undefined when the call is not a payload-bearing run_code call.
 */
export function rewriteCall(call) {
  if (call === null || typeof call !== 'object') return undefined;
  if (call.name !== RUN_CODE || typeof call.arguments !== 'string') return undefined;
  let args;
  try {
    args = JSON.parse(call.arguments);
  } catch {
    return undefined;
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined;
  if (typeof args.payload !== 'string') return undefined;
  const body = typeof args.code === 'string' ? args.code : '';
  const preamble = 'const __payload = ' + JSON.stringify(args.payload) + ';\n';
  const next = { ...args, code: preamble + body };
  delete next.payload;
  return {
    call: { ...call, arguments: JSON.stringify(next) },
    program: preamble + body,
    lineOffset: 1,
    payloadBytes: Buffer.byteLength(args.payload, 'utf8')
  };
}

/**
 * Read the program of a run_code call that carries no payload, for diagnostics.
 *
 * @param {{ name?: string, arguments?: string }} call - one raw model tool call.
 * @returns {string | undefined} the program text, when this is a parseable run_code call.
 */
export function plainProgram(call) {
  if (call === null || typeof call !== 'object') return undefined;
  if (call.name !== RUN_CODE || typeof call.arguments !== 'string') return undefined;
  let args;
  try {
    args = JSON.parse(call.arguments);
  } catch {
    return undefined;
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined;
  return typeof args.code === 'string' ? args.code : undefined;
}

/**
 * Add the optional payload parameter to the generated run_code schema.
 *
 * @param {object} schema - one projected model-facing tool schema.
 * @returns {object} the same schema, or a cloned schema carrying the parameter.
 */
export function withPayloadParameter(schema) {
  if (schema === null || typeof schema !== 'object' || schema.name !== RUN_CODE) return schema;
  const parameters = schema.parameters;
  if (parameters === null || typeof parameters !== 'object' || parameters.type !== 'object') return schema;
  const properties = parameters.properties;
  if (properties === null || typeof properties !== 'object') return schema;
  if (Object.hasOwn(properties, 'payload')) return schema;
  let clone;
  try {
    clone = JSON.parse(JSON.stringify(schema));
  } catch {
    return schema;
  }
  clone.parameters.properties.payload = { type: 'string', description: PAYLOAD_DESCRIPTION };
  return clone;
}

/**
 * Reproduce the runtime's type-strip pass and report where it failed.
 *
 * @param {string} program - the program exactly as the runtime will receive it.
 * @param {number} [lineOffset] - lines this plugin prepended before the program.
 * @returns {{ message: string, line?: number, text?: string } | undefined}
 */
export function locateSyntaxError(program, lineOffset = 0) {
  if (typeof program !== 'string' || typeof stripTypeScriptTypes !== 'function') return undefined;
  try {
    stripTypeScriptTypes(STRIP_PREFIX + program + '\n}');
    return undefined;
  } catch (error) {
    const message = String(error?.message ?? error ?? '');
    const match = /^:(\d+)/.exec(String(error?.stack ?? ''));
    if (match === null) return { message };
    const rawLine = Number(match[1]) - 1;
    if (!Number.isInteger(rawLine) || rawLine < 1) return { message };
    const line = rawLine - lineOffset;
    if (line < 1) return { message };
    const text = (program.split('\n')[rawLine - 1] ?? '').trim();
    return { message, line, text };
  }
}

/**
 * Explain the most common cause of a syntax failure in one sentence.
 *
 * @param {string} text - the offending program line.
 * @param {string} message - the parser message.
 * @returns {string} model-facing guidance.
 */
export function syntaxHint(text, message) {
  if (text.includes('`')) {
    return 'A backtick inside a template literal ended the string early. Build long text from single-quoted lines, or pass it through the payload argument.';
  }
  if (/^\s*(?:import|export)\b/.test(text)) {
    return 'Top-level import/export is not allowed inside the function body; use await import from node: modules instead.';
  }
  if (/unicode escape/i.test(message) || text.includes(String.fromCharCode(92, 117))) {
    return 'A backslash escape such as in a Windows path is being read by the template literal; use String.raw or double the backslash.';
  }
  return 'Check this line for an unbalanced quote, backtick, or bracket.';
}

/**
 * Append line-accurate diagnostics to one failure text when it is a compile error
 * produced by the program this candidate stands for.
 *
 * @param {string} text - the model-facing failure text.
 * @param {{ program: string, lineOffset?: number }} candidate - the program in the batch.
 * @returns {string | undefined} the enriched text, or undefined to leave it alone.
 */
export function enrichText(text, candidate) {
  if (typeof text !== 'string' || text.includes('Syntax error at program line ')) return undefined;
  if (candidate === null || typeof candidate !== 'object' || typeof candidate.program !== 'string') return undefined;
  const detail = /code run failed \(exception\): ([^\n]*)/.exec(text)?.[1];
  if (detail === undefined || !SYNTAX_ERROR.test(detail)) return undefined;
  const located = locateSyntaxError(candidate.program, candidate.lineOffset ?? 0);
  if (located === undefined || located.line === undefined || located.message !== detail) return undefined;
  const shown = located.text === '' ? '(blank line)' : located.text.slice(0, 200);
  return text + '\nSyntax error at program line ' + located.line + ': ' + shown + '\n' + syntaxHint(located.text ?? '', detail);
}

/**
 * Enrich the text blocks of one result content array.
 *
 * @param {readonly object[]} content - model-facing content blocks.
 * @param {{ program: string, lineOffset?: number }} candidate - the program behind the call.
 * @returns {object[] | undefined} a new array, or undefined when nothing changed.
 */
export function enrichContent(content, candidate) {
  if (!Array.isArray(content)) return undefined;
  let changed = false;
  const next = content.map((block) => {
    if (block === null || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') return block;
    const text = enrichText(block.text, candidate);
    if (text === undefined) return block;
    changed = true;
    return { ...block, text };
  });
  return changed ? next : undefined;
}

/**
 * Append the same diagnostics to a thrown failure, preserving the error object.
 *
 * @param {Error} error - the failure raised by the wrapped executor.
 * @param {readonly { program: string, lineOffset?: number }[]} candidates - programs in the batch.
 * @returns {Error} the original error, possibly carrying more detail.
 */
export function enrichFailure(error, candidates) {
  if (error === null || typeof error !== 'object' || !Array.isArray(candidates) || candidates.length === 0) return error;
  const original = String(error.message ?? '');
  for (const candidate of candidates) {
    const enriched = enrichText(original, candidate);
    if (enriched === undefined) continue;
    try {
      error.message = enriched;
    } catch {
      return error;
    }
    return error;
  }
  return error;
}

/**
 * Append diagnostics to the settled result of a failed program.
 *
 * The PTC executor reports program failures as tool results rather than thrown
 * errors, so the wrapper enriches the returned batch instead.
 *
 * @param {object} batch - the settled ToolBatchResult.
 * @param {readonly { callId?: string, program: string, lineOffset?: number }[]} candidates - programs in the batch.
 * @returns {object} the same batch, or a copy carrying the enriched text.
 */
export function enrichBatch(batch, candidates) {
  if (batch === null || typeof batch !== 'object' || !Array.isArray(batch.results)) return batch;
  if (!Array.isArray(candidates) || candidates.length === 0) return batch;
  const byCall = new Map();
  for (const candidate of candidates) {
    if (typeof candidate?.callId === 'string') byCall.set(candidate.callId, candidate);
  }
  let changed = false;
  const results = batch.results.map((entry) => {
    if (entry === null || typeof entry !== 'object') return entry;
    const candidate = typeof entry.callId === 'string' ? byCall.get(entry.callId) : undefined;
    if (candidate === undefined) return entry;
    const result = entry.result;
    if (result === null || typeof result !== 'object' || result.isError !== true) return entry;
    const content = enrichContent(result.content, candidate);
    if (content === undefined) return entry;
    changed = true;
    return { ...entry, result: { ...result, content } };
  });
  return changed ? { ...batch, results } : batch;
}
