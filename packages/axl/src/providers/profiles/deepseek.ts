import type { PricingTable, ProviderProfile, ReasoningEmit } from '../openai-compatible.js';
import { attachBuiltinTablePricingPolicy } from '../builtin-table-pricing.js';

/**
 * Off-peak prices, read 2026-12-26 from
 * https://api-docs.deepseek.com/quick_start/pricing. `deepseek-v4-flash` is a
 * legacy name: responses report `deepseek-flash`, which is what gets priced.
 */
const DEEPSEEK_PRICING: PricingTable = {
  'deepseek-flash': [0.15e-6, 0.6e-6, 0.02],
  'deepseek-v4-flash': [0.15e-6, 0.6e-6, 0.02],
  'deepseek-v4-pro': [0.66e-6, 1.98e-6, 1 / 30],
};

/**
 * Peak hours cost double: 01:00-04:00 and 06:00-10:00 UTC, Monday to Friday.
 * Chinese public holidays are off-peak, but Axl has no calendar of them, so
 * peak-hour calls on those days are reported at twice their price.
 */
function deepseekRateMultiplier(at: Date): number {
  const day = at.getUTCDay();
  const hour = at.getUTCHours();
  const isPeak = day >= 1 && day <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
  return isPeak ? 2 : 1;
}

// Thinking models: the classic `deepseek-reasoner` (retires 2026-07-24) and the
// V4 thinking families. They reason automatically and reject/ignore sampling
// params; non-thinking `deepseek-chat` keeps them.
const isReasoner = (model: string) => /reasoner|v4|deepseek-flash/i.test(model);

/**
 * DeepSeek thinking models (`deepseek-reasoner`) reason automatically — there is
 * no `reasoning_effort` knob — and they reject sampling params (`temperature`,
 * `top_p`, penalties) while thinking. So effort is a no-op here; we only strip
 * temperature for reasoner models. `deepseek-chat` behaves like a normal model.
 */
const deepseekEmit: ReasoningEmit = (_body, _resolved, model) => ({
  stripTemperature: isReasoner(model),
});

/**
 * DeepSeek. OpenAI-compatible at `https://api.deepseek.com/v1`.
 *
 * - Reasoning text arrives in `message.reasoning_content` (captured to
 *   thinking) and MUST be echoed back on tool-call turns or the API 400s mid
 *   tool-loop — the turn-aware `on-tool-call-turns` round-trip handles that.
 * - No strict `json_schema`; falls back to `json_object`.
 * - Reasoner models reject sampling params (temperature stripped; `top_p` and
 *   penalties stripped if engine-set — they are user-only here, so listed for
 *   intent + future-proofing).
 */
export const DEEPSEEK_PROFILE: ProviderProfile = {
  name: 'deepseek',
  label: 'DeepSeek',
  defaultBaseUrl: 'https://api.deepseek.com/v1',
  envApiKey: 'DEEPSEEK_API_KEY',
  envBaseUrl: 'DEEPSEEK_BASE_URL',
  pricing: { kind: 'table', table: DEEPSEEK_PRICING, match: 'exact' },
  reasoning: {
    emit: deepseekEmit,
    capture: 'reasoning_content',
    roundTrip: 'on-tool-call-turns',
  },
  capabilities: {
    supportsJsonSchema: false,
    forbiddenParams: (model) =>
      isReasoner(model) ? ['top_p', 'presence_penalty', 'frequency_penalty'] : [],
  },
};

attachBuiltinTablePricingPolicy(DEEPSEEK_PROFILE, {
  canonicalBaseUrl: 'https://api.deepseek.com/v1',
  requireCacheSplit: true,
  rateMultiplier: deepseekRateMultiplier,
});
