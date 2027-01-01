# AI Writing fixtures

`micro-session-v3-gap-filling.response.json` is the complete dev response for
the first generation of exercise 2 in the provider's November 28 follow-up
for ADR-0202. It includes the full set of ten questions and the session plan.

Scrubbed live Writing Dev failure captures supplied on 2026-12-21 are named
`*-*.capture.json`: six responses for #1489 and three distinct practice-session
409s for #2486. `v3-privacy-erasure-dev.capture.json` records the #1456 Dev
deletion and repeated-deletion responses; its Authorization value is redacted
and its identities are synthetic. No private erasure credential is stored here.

The 2026-12-31 #2736 handoff captures are `assistant_*`,
`vocab_*`, and `progress_*` (12 exchanges). They are synthetic, scrubbed Dev exchanges
from provider revision `9455263`; their source and per-capture timestamps are
recorded in each fixture and in
[`ai-writing-assistant-v1.md`](../../../docs/contracts/ai-services/ai-writing-assistant-v1.md).
They do not prove Production behavior.

## Response limits (#377)

AIHUB reads an AI Service response as untrusted input. It bounds the body it
reads, bounds the text it passes on, and removes control characters from that
text. Each limit below is set from what these captures hold, with room to spare.
To raise one, measure again here first.

| Limit                             | Value        | Where it is enforced                                                                       |
| --------------------------------- | ------------ | ------------------------------------------------------------------------------------------ |
| Writing response body             | 256 KiB      | `WRITING_RESPONSE_MAX_BYTES` in `src/catalog/operations/operation-catalog.ts`, per request |
| Feedback, explanation, label text | 4,000 units  | `MODEL_TEXT_MAX_LENGTH` in `src/contracts/model-text.ts`, per field                        |
| Quotation or transcript           | 20,000 units | `MODEL_QUOTE_MAX_LENGTH` in `src/contracts/model-text.ts`, per field                       |

A unit is a UTF-16 code unit.

Chunking does not change what a body can cost (#2242). The reader copies
each arriving chunk into one buffer that doubles up to the limit and drops
the chunk, so while a body is being read it retains at most one buffer of
the limit — 256 KiB here, under 512 KiB transiently while the buffer grows —
whether the body arrived in one-byte writes or in one write. The regression
(`downstream-http.client.fragmented.spec.ts`) measures this over real
loopback HTTP through the real Undici pool: the same JSON bytes, fragmented
and coalesced, are paused mid-body and the heap after a forced collection is
compared. The previous array-of-chunks reader retained 6,668,319 bytes for
32 KiB of one-byte chunks; the copying reader stays within 512 KiB of the
coalesced sample, and the same paused comparison at this 256 KiB limit
(128 KiB sent one byte at a time) stays within its 512 KiB slack.

What the captures show:

- The largest response is `grade-v3-task2.response.json` at 17,759 bytes, so the
  body limit is about 14.8 times it.
- The longest text a customer receives is 982 units (`micro-grade-long-writing`
  `.data.comment`); the longest `feedback_detail` entry is 978. The text limit is
  about four times that. The `coT` strings, up to 2,193 units, are dropped by the
  adapters and never reach a customer, so they do not count.
- A quotation comes from the essay, which AIHUB refuses past 20,000 units, so no
  honest quotation is longer than the quotation limit.
- No captured string holds a control character, so the removal never changes a
  fixture.

To measure again, walk every `*.response.json`, and record the largest file size
and the longest string outside `data.coT`.
