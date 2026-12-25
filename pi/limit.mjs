// Texture's limit on how long one reply can be. Pi asks a provider for as long a reply as the model can give, and one that
// takes prepaid credit (OpenRouter, say) refuses a message whose longest reply you couldn't pay for. So models here are given
// a lower maximum: the one set in Texture (replyLimit in its settings file; 0: the model's own), read before each message.
// A model whose maximum is lower keeps that.
import { readFileSync } from 'node:fs';

const usual = 64000;
function limit() {
  try {
    const { replyLimit } = JSON.parse(readFileSync(process.env.TEXTURE_SETTINGS, 'utf8'));
    return Number.isInteger(replyLimit) && replyLimit >= 0 ? replyLimit : usual;
  } catch { return usual; }
}
const own = new WeakMap(); // each model's own maximum
function apply(model) {
  if (!model || !(model.maxTokens > 0)) return;
  if (!own.has(model)) own.set(model, model.maxTokens);
  const max = limit();
  try { model.maxTokens = max ? Math.min(own.get(model), max) : own.get(model); } catch {} // frozen: as it was
}

export default function (pi) {
  pi.on('session_start', (_event, ctx) => apply(ctx.model));
  pi.on('model_select', (event, ctx) => { apply(event.model); apply(ctx.model); });
  pi.on('before_agent_start', (_event, ctx) => apply(ctx.model));
}
