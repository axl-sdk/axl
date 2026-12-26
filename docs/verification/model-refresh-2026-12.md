# December 2026 model refresh: live verification

**Date:** 2026-12-24 and 2026-12-26. **Suite:** `pnpm test:integration:frontier`,
`integration-frontier-models.test.ts`. Costs below are Axl's own estimates, checked against
prices written by hand from each vendor's page, not against invoices.

## Verified through `ctx.ask`

| Models | What passed |
|---|---|
| `claude-opus-5-6`, `claude-sonnet-5-6`, `claude-fable-5-2` | Effort `none` and `max`, a dropped `temperature`, schema asks, streaming, two-step tool loops (streamed and not) with no reasoning lost, exact cost |
| `gpt-6.1-terra`, `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.3-astra` on `openai-responses:` | The same |
| The same four on `openai:` | The same, without tools |
| `gemini-4-carbon`, `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-helium` | The same, plus image input through Interactions. Ten schema asks on Neon and Carbon returned no malformed calls |
| `gemini-transcribe-1` | Upload with timestamps and speakers, custom vocabulary, and a caller-owned file |

| Behavior | Result |
|---|---|
| Sessions that switch model after a tool ask: Opus 5.5 → 5.6, Fable 5.2 → Opus 5.6, GPT-6.1 Sol → 6.2 Sol, GPT-6.2 Sol → Sonnet 5.6, Gemini 3.8 Flash → Helium | All continued, with no reported reasoning loss |
| Edited earlier message on the three Claude models and GPT-6.2 Sol | Call succeeds; one block dropped and reported as a prefix mismatch |
| Claude schema enforcement failure, using Anthropic's published test schema | Ask fails with `ProviderError`; budget marked `unpriced`, streamed and not |
| System prompt cache on Sonnet 5.6 and GPT-6.2 Sol | Written on the first ask, read on the second, cost exact |
| 12-hour cache write on GPT-6.2 Sol | 2,554 tokens reported as written for 12 hours, priced at 2.5x input |
| Rerouted Gemini IDs (2.5 Flash, 3.5 Flash, 3.7 Flash) | Response names the newer model; Axl prices by it |
| Cut-off Gemini answers with images, streamed and not | Google returns `incomplete` with full usage and closed steps; half-written tool calls are left out (6 of 6 streamed tries) |
| Gemini 3.8 Flash using its whole limit on thinking | Google returns `content: {}` and leaves out the answer token count |
| Three everyday tasks at a 4,096 limit | Cut off: Gemini 4 and Helium 7 of 12, Claude Opus and Sonnet 5.6 2 of 6, GPT-6.2 Sol and 6.3 Astra 0 of 6. Two of the tasks repeated on Gemini at 16,384: 3 of 8, down from 6 of 8 |
| `deepseek-v4-flash` | Answers as `deepseek-flash`; `deepseek-v4-pro` keeps its name |

## Not verified

- `claude-mythos-5-2`: needs a verified organization. It uses Fable 5.2's rules, which
  Anthropic documents as the same model.
- Gemini 4 cache writes: the charge starts January 12, 2027. In 30 calls of 7,000 to 30,000
  input tokens before then, no response reported a write count or a cache hit. Whether turning
  writes off on `generateContent` changes the bill is also open.
- Mistral: this account can't call its models, so its prices come from the price page only.
- Prompts above 272,000 tokens on the new GPT models, and all costs against invoices.
