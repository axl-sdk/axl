/**
 * Model IDs for the live provider tests, named by what a test needs from the
 * model, so a retirement is a one-line change here.
 *
 * Rows that certify one specific model (frontier, effort clamp, pricing of an
 * exact ID) keep the ID in the test itself.
 *
 * IDs are bare; prefix the provider (`openai:`, `google:`, ...) at the call site.
 */
export const LIVE_MODELS = {
  /** Cheap OpenAI model for text, schema, streaming and Responses tools. Reasons by default. */
  openai: 'gpt-6-luna',
  /** Cheap OpenAI model for function tools on Chat Completions. */
  openaiChatTools: 'gpt-5.6-luna',
  /** Recorded audio on Chat Completions. */
  openaiAudio: 'gpt-audio-1.5',
  /** Cheap Claude model. Thinks by default and drops `temperature`. */
  anthropic: 'claude-haiku-5-5',
  /** Claude model that takes a manual thinking budget. */
  anthropicManualThinking: 'claude-haiku-4-5',
  /** Claude model with adaptive thinking and a manual-budget fallback, used for prompt caching. */
  anthropicAdaptiveThinking: 'claude-sonnet-4-6',
  /** Cheap Gemini model. */
  gemini: 'gemini-3.5-flash-lite',
  /** Gemini model that takes an integer thinking budget. */
  geminiThinkingBudget: 'gemini-2.5-flash-lite',
  /** Gemini model for recorded audio; needs an audio rate for exact-cost rows. */
  geminiAudio: 'gemini-3.5-flash-lite',
  /** Cheap OpenRouter slug for text, tools, images and schema. */
  openrouter: 'openai/gpt-6-luna',
  /** OpenRouter slug that accepts recorded audio. */
  openrouterAudio: 'google/gemini-3.5-flash-lite',
} as const;
