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

/** Cordis plugin name. */
export const name = 'ptc-payload';

/** The wrapper needs the tool registry to resolve each agent's executor. */
export const inject = ['tools'];

/** Augment every agent's PTC executor as soon as one becomes resolvable. */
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
}

export default { name, inject, apply };
