/**
 * dsh-ptc-payload - a thin wrapper around the PTC executor that adds a `payload`
 * side channel to `run_code` and line-accurate syntax diagnostics.
 *
 * The model passes long text as a plain string argument. The wrapper turns it
 * into a JSON string literal bound to `__payload`, so the text never becomes
 * program source and needs no escaping.
 *
 * @module dsh-ptc-payload
 */

import { PtcExecutor } from '@deepseek-ai/dsh-tool-executor-ptc';
import { enrichBatch, enrichContent, enrichFailure, plainProgram, rewriteCall, withPayloadParameter } from './payload.js';

const SECTION = [
  '## Long text: the payload argument',
  '',
  'run_code also accepts an optional payload string. Inside the program it is',
  'bound to __payload as ordinary text: it never passes through the program',
  'source, so backticks, quotes and dollar-brace sequences need no escaping.',
  '',
  'Use it whenever a program writes a document, a template, or a script.',
  'Prefer it over embedding text in a template literal. For documents larger',
  'than a few KB, still write in chunks and append with tools.edit.',
  '',
  'A syntax error message names the failing program line: fix that line',
  'instead of resending the whole program.'
].join('\n');

/** PTC executor with the payload side channel and syntax diagnostics. */
export class PayloadPtcExecutor extends PtcExecutor {
  constructor(ctx, config) {
    super(ctx, config);
    this.sections = [
      ...(this.sections ?? []),
      { name: 'tools:ptc-payload', order: 5100, interpolate: false, text: SECTION },
    ];
    this.pending = new Map();
  }

  describe(tools) {
    const described = super.describe(tools);
    if (described === null || typeof described !== 'object') return described;
    const schemas = Array.isArray(described.schemas)
      ? described.schemas.map(withPayloadParameter)
      : described.schemas;
    return { ...described, schemas };
  }

  async execute(input) {
    const calls = Array.isArray(input?.calls) ? input.calls : [];
    const rewritten = [];
    const candidates = [];
    for (const call of calls) {
      const next = rewriteCall(call);
      if (next === undefined) {
        rewritten.push(call);
        const program = plainProgram(call);
        if (program !== undefined) candidates.push({ callId: call.id, program, lineOffset: 0 });
        continue;
      }
      rewritten.push(next.call);
      candidates.push({ callId: call.id, program: next.program, lineOffset: next.lineOffset });
      (this.pending ??= new Map()).set(call.id, next.lineOffset);
    }
    try {
      const batch = await super.execute({ ...input, calls: rewritten });
      return candidates.length === 0 ? batch : enrichBatch(batch, candidates);
    } catch (error) {
      for (const candidate of candidates) this.pending?.delete(candidate.callId);
      throw candidates.length === 0 ? error : enrichFailure(error, candidates);
    }
  }
}

/** Cordis plugin name. */
export const name = 'ptc-payload';

/** Services this wrapper needs before it can replace the executor. */
export const inject = ['tools', 'systemPrompt', 'ptcRuntime'];

/** Replace the scope's PTC executor with the payload-aware wrapper. */
export function apply(ctx, config) {
  const executor = new PayloadPtcExecutor(ctx, config);
  ctx.tools.setExecutor(executor);
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next();
    return enrichDecision(exec, result, decision, executor.pending);
  });
}

/**
 * Add line diagnostics to a settled run_code failure before it is committed.
 *
 * @param {object} exec - the execution that just ran, with already-rewritten arguments.
 * @param {object} result - the dispatch outcome.
 * @param {object} decision - the post-execute decision from inner listeners.
 * @param {Map<string, number>} pending - line offsets recorded by execute.
 * @returns {object|undefined} the decision, replaced with enriched content when applicable.
 */
async function enrichDecision(exec, result, decision, pending) {
  if (exec === null || typeof exec !== 'object' || exec.name !== 'run_code') return decision;
  if (decision === null || typeof decision !== 'object' || decision.kind !== 'accept') return decision;
  const args = exec.arguments;
  if (args === null || typeof args !== 'object' || typeof args.code !== 'string') return decision;
  const content = Array.isArray(decision.content) ? decision.content : result?.content;
  if (!Array.isArray(content)) return decision;
  const lineOffset = pending?.get(exec.callId) ?? 0;
  pending?.delete(exec.callId);
  const enriched = enrichContent(content, { program: args.code, lineOffset });
  return enriched === undefined ? decision : { ...decision, content: enriched };
}

export default { name, inject, apply };
