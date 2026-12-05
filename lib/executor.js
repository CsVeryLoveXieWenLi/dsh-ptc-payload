/**
 * Factory for the PTC executor wrapper. Kept free of host imports so the same
 * definition serves the plugin entry (which loads the host's PtcExecutor) and
 * the unit tests (which pass the locally installed one).
 *
 * @module dsh-ptc-payload/executor
 */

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

/**
 * Build the wrapper class around the host's PTC executor.
 *
 * @param {Function} PtcExecutor - the host's exported executor class.
 * @returns {Function} a subclass adding the payload channel and diagnostics.
 */
export function definePayloadExecutor(PtcExecutor) {
  return class PayloadPtcExecutor extends PtcExecutor {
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
  };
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
export async function enrichDecision(exec, result, decision, pending) {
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
