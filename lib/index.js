/**
 * dsh-ptc-payload - adds a `payload` side channel and line-accurate syntax
 * diagnostics to the PTC `run_code` tool.
 *
 * The host's own `PtcExecutor` is resolved from the running DSH installation,
 * never from a copy installed beside this bundle: a profile-local copy would
 * miss the executor's peer packages and fail to load.
 *
 * @module dsh-ptc-payload
 */

import { createRequire } from 'node:module';
import { definePayloadExecutor, enrichDecision } from './executor.js';

export { definePayloadExecutor } from './executor.js';
export { enrichDecision } from './executor.js';

const HOST_SPEC = '@deepseek-ai/dsh-tool-executor-ptc';

/**
 * Resolve the executor class from the host process instead of this package.
 *
 * The DSH CLI record its bin path in `process.argv[1]`; requiring from there
 * reaches the installation that is actually running, with every peer package
 * already present. `require` of an ESM package works on the Node versions DSH
 * supports, and keeps plugin activation synchronous.
 *
 * @returns {Function | undefined} the host `PtcExecutor` class, when resolvable.
 */
function loadHostExecutor() {
  const anchors = [];
  if (typeof process.argv[1] === 'string' && process.argv[1] !== '') anchors.push(process.argv[1]);
  if (typeof process.argv[0] === 'string' && process.argv[0] !== '') anchors.push(process.argv[0]);
  for (const anchor of anchors) {
    try {
      const require = createRequire(anchor);
      const entry = require.resolve(HOST_SPEC);
      const loaded = require(entry);
      if (typeof loaded?.PtcExecutor === 'function') return loaded.PtcExecutor;
    } catch {
      /* try the next anchor */
    }
  }
  return undefined;
}

/** Cordis plugin name. */
export const name = 'ptc-payload';

/** Services this wrapper needs before it can replace the executor. */
export const inject = ['tools', 'systemPrompt', 'ptcRuntime'];

/** Replace the scope's PTC executor with the payload-aware wrapper. */
export function apply(ctx, config) {
  const PtcExecutor = loadHostExecutor();
  if (PtcExecutor === undefined) {
    throw new Error(
      'dsh-ptc-payload: cannot resolve ' + HOST_SPEC + ' from the running DSH installation; '
      + 'load this bundle from a DSH profile instead of a standalone process',
    );
  }
  const Executor = definePayloadExecutor(PtcExecutor);
  const executor = new Executor(ctx, config);
  ctx.tools.setExecutor(executor);
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next();
    return enrichDecision(exec, result, decision, executor.pending);
  });
}

export default { name, inject, apply };
