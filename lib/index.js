/**
 * dsh-ptc-payload - adds a `payload` side channel and line-accurate syntax
 * diagnostics to the PTC `run_code` tool.
 *
 * The plugin mounts at the deployment root and augments whichever PTC executor
 * an agent scope resolves to. It never registers or replaces an executor, so a
 * failure here cannot leave an agent without one.
 *
 * @module dsh-ptc-payload
 */

import { enrichDecision, wrapExecutor } from './wrap.js';

export { wrapExecutor } from './wrap.js';
export { enrichDecision } from './wrap.js';

/**
 * Prompt text that overrides the stock "two required arguments" wording. The
 * generated SDK block never mentions `payload`, and a schema parameter alone is
 * not enough: models follow the prose.
 */
const PAYLOAD_SECTION = [
  '## run_code: put long text in `payload`',
  '',
  '`run_code` also takes an optional `payload` string; the program reads it as',
  '`__payload`. It arrives as data, never as source, so backticks, quotes and',
  '`${...}` need no escaping.',
  '',
  '- Writing a file, emitting a document, or embedding text longer than a few',
  '  lines: put that text in `payload`, not in the program.',
  '- Never embed file contents in a template literal. Use a template literal',
  '  only for short code that contains no backtick and no `${`.',
  '- Example:',
  '  run_code({ description: "write guide", payload: "# Guide...", code: "await tools.write({ file_path: \'guide.md\', content: __payload })" })',
].join('\n');

/** Cordis plugin name. */
export const name = 'ptc-payload';

/** The wrapper resolves executors and registers its prompt section. */
export const inject = ['tools', 'systemPrompt'];

/** Augment every agent's PTC executor and teach the model to use it. */
export function apply(ctx) {
  const state = { wrapped: new WeakSet(), pending: new Map() };
  const ensure = (agent) => {
    if (agent === null || agent === undefined) return;
    let executor;
    try {
      executor = ctx.tools.selectExecutor(agent);
    } catch {
      return;
    }
    wrapExecutor(executor, state);
  };
  ctx.on('agent/created', ({ agent }) => {
    ensure(agent);
  }, { global: true });
  ctx.on('agent/pre-step', async (context, next) => {
    ensure(context?.agent);
    return next();
  }, { global: true });
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next();
    return enrichDecision(exec, result, decision, state.pending);
  });
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'tools:ptc-payload',
    order: ctx.systemPrompt.getSectionOrder('TOOLS_SDK') + 100,
    interpolate: false,
    text: ({ scope }) => {
      if (scope === undefined) return '';
      try {
        return state.wrapped.has(ctx.tools.selectExecutor(scope)) ? PAYLOAD_SECTION : '';
      } catch {
        return '';
      }
    },
  }), 'ptc-payload prompt');
}

export default { name, inject, apply };
