/**
 * Wrap a live PTC executor instance with the payload channel and diagnostics.
 *
 * The wrapper patches the instance rather than replacing it: the preset keeps
 * owning its executor, and a failure here can never leave the agent without one.
 *
 * @module dsh-ptc-payload/wrap
 */

import { enrichBatch, enrichContent, enrichFailure, plainProgram, rewriteCall, withPayloadParameter } from './payload.js';

/**
 * Install the wrapper on one executor instance.
 *
 * @param {object} executor - the executor resolved for an agent scope.
 * @param {{ wrapped: WeakSet, pending: Map }} state - per-plugin bookkeeping.
 * @returns {boolean} whether this call installed the wrapper.
 */
export function wrapExecutor(executor, state) {
  if (executor === null || typeof executor !== 'object') return false;
  if (state.wrapped.has(executor)) return false;
  if (typeof executor.describe !== 'function' || typeof executor.execute !== 'function') return false;
  state.wrapped.add(executor);

  const originalDescribe = executor.describe.bind(executor);
  const originalExecute = executor.execute.bind(executor);

  executor.describe = (tools) => {
    const described = originalDescribe(tools);
    if (described === null || typeof described !== 'object') return described;
    const schemas = Array.isArray(described.schemas)
      ? described.schemas.map(withPayloadParameter)
      : described.schemas;
    return { ...described, schemas };
  };

  executor.execute = async (input) => {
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
      state.pending.set(call.id, next.lineOffset);
    }
    try {
      const batch = await originalExecute({ ...input, calls: rewritten });
      return candidates.length === 0 ? batch : enrichBatch(batch, candidates);
    } catch (error) {
      for (const candidate of candidates) state.pending.delete(candidate.callId);
      throw candidates.length === 0 ? error : enrichFailure(error, candidates);
    }
  };

  return true;
}

/**
 * Add line diagnostics to a settled run_code failure before it is committed.
 *
 * @param {object} exec - the execution that just ran, with already-rewritten arguments.
 * @param {object} result - the dispatch outcome.
 * @param {object} decision - the post-execute decision from inner listeners.
 * @param {Map<string, number>} pending - line offsets recorded by the execute wrapper.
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
