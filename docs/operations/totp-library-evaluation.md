# TOTP library evaluation: OTPAuth vs otplib

Status: evaluation completed for
[#2087](https://github.com/AiHub-Ecosystem/aihub-be/issues/2087). No
migration is authorized by this document; production code, the dependency
manifest, and the lockfile are untouched by the evaluation.

## Decision

**Retain the hand-written TOTP and Base32 implementation in
`src/modules/auth/mfa/application/mfa-policy.ts`. Do not adopt OTPAuth or
otplib now.** Revisit only when a named trigger fires:

- T1 - a security audit requires a vetted OTP library on the authentication
  path regardless of line count.
- T2 - Auth needs OTP variants beyond the current six-digit SHA-1 TOTP (for
  example HOTP counters or hardware-key flows) that would share one library
  surface.
- T3 - the hand-written policy needs a change beyond the small base32 edge
  fix recorded below, so the adapter cost is already being paid.

If a trigger fires, OTPAuth is the preferred candidate, using the
generate-loop adapter recorded under Follow-up. otplib is declined for this
seam: its `verifySync` throws on malformed codes, needs `epochTolerance`
set explicitly to reproduce the fixed three-step window, and carries the
largest footprint of the three options, while its advantages (secret
guardrails, a ready-made `timeStep`) are already covered by the current
policy and the transactional step claim.

## Scope and method

The evaluation compares the candidates with the current implementation on
synthetic fixtures only, locally. Versions tested are the npm releases
current at evaluation time: OTPAuth 9.6.0 (published 2026-11-02) and otplib
13.6.0 (published 2026-10-31). The harness ran on the evaluation host's
Node 26.14.0; the repository runtime stays Node 22 (ADR-0141), so Node 22
evidence below is package metadata plus successful ESM imports, not a
Node 22 run.

The current policy under test:

- `generateTotpSecret` returns 20 random bytes base32-encoded (32 chars).
- `matchingTotpStep` checks exactly the counters at -1, 0, +1 (never below
  0), compares with `constantTimeEquals`, returns the matched step only
  when exactly one step matches, and throws on a stored secret outside
  `[A-Z2-7]+`.
- Recovery Codes are 10 random bytes encoded to 16 base32 chars, grouped
  `XXXX-XXXX-XXXX-XXXX`, and hashed SHA-256 over the normalized value.
- Enrollment returns
  `otpauth://totp/AIHUB%3A<email>?secret=…&issuer=AIHUB&algorithm=SHA1&digits=6&period=30`
  (`auth-mfa.service.ts`).

Five variants were compared: the current policy, OTPAuth `validate`,
OTPAuth generation in a three-step loop, otplib `verifySync` with
`epochTolerance: 30`, and otplib generation in the same loop. The loop
variants keep the current counting and comparison and delegate only token
generation.

## Findings

### RFC 4226 and the fixed three-step window

All five variants generate the ten RFC 4226 Appendix D codes for the
`12345678901234567890` secret (`755224` … `520489`) and produce identical
results on the window matrix (code for counter 1 accepted at t=0s, 30s,
59s, 60s, and 89s, rejected at 90s and 119s; counter 0 code accepted at
59s as the -1 step). The baseline spec passes before the comparison
(`mfa-policy.spec.ts`, 9 tests).

Two API shapes deserve note:

- OTPAuth takes the window in steps (`window: 1`), which is the current
  semantic directly.
- otplib takes `epochTolerance` in **seconds**. With integer epochs,
  `epochTolerance: 30` at period 30 always selects exactly the counters
  -1, 0, +1 (clamped at 0), so the counter set matches. The default
  tolerance is 0 (current step only), so an adoption that forgets the
  option silently narrows the window.

### Constant-time comparison and ambiguous matches

All three implementations compare equal-length six-digit strings without
early exit per character: the current policy uses
`crypto.timingSafeEqual`; OTPAuth ships a JavaScript XOR loop after a
length check; otplib's crypto plugin delegates to its core XOR loop.

The difference is match counting. The current policy checks all three
steps and refuses a code that matches more than one step, as ADR-0087
requires for Recovery Code regeneration. Both libraries' `validate`
functions return on the **first** match. An adjacent-step collision is
reachable: for the RFC secret, counters 910737 and 910738 both produce
`911617`. At that step the current policy refuses the code while OTPAuth
`validate` and otplib `verifySync` accept it as the current step. The
generate-loop variants preserve the refusal. Exact parity therefore
requires the loop adapter for either library; neither `validate` is a
drop-in replacement.

### Malformed codes and stored secrets

| Case                              | Current                                                                         | OTPAuth `validate`                    | otplib `verifySync`                                |
| --------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------- | -------------------------------------------------- |
| Code not six digits               | invalid                                                                         | invalid (`null`)                      | **throws** `TokenLengthError` / `TokenFormatError` |
| Lowercase secret                  | throws                                                                          | accepts                               | accepts                                            |
| Spaces or `=` padding in secret   | throws                                                                          | accepts                               | throws                                             |
| Invalid character (`0`, `!`, `-`) | throws                                                                          | throws                                | throws                                             |
| Empty secret                      | throws                                                                          | empty key, no match for a normal code | throws `SecretMissingError`                        |
| One-char secret `A`               | decodes to an empty key; the empty-key code (`812658` at counter 1) **matches** | same empty-key acceptance             | throws (base32 error)                              |
| Short secret (`AAAA`, 2 bytes)    | treated as a 2-byte key                                                         | treated as a 2-byte key               | throws `SecretTooShortError` (< 16 bytes)          |

Stored secrets are always the 32-char output of `generateTotpSecret`, so
the lenient and short-secret rows are reachable only through corrupt
storage. They still matter for parity: an adapter must keep a strict
pre-check (the current `[A-Z2-7]+` refusal, ideally tightened to the
stored length) before delegating decode, and otplib adoption must map its
token errors to the generic invalid-credential result while leaving
secret/storage errors loud.

### Matched step and #586

The single-use work in [#586](https://github.com/AiHub-Ecosystem/aihub-be/issues/586)
needs the matched step: the current policy returns it, and the Postgres
repository claims it inside the same transaction as session creation,
factor removal, or regeneration (`claimTotpStep` in
`auth-mfa-session.guard.ts`). OTPAuth returns a delta (`step = counter +
delta`) and offers `afterCounter`; otplib returns `timeStep` and
`afterTimeStep`. Both identify the step, and neither library's replay
check replaces the transactional claim, which remains the atomic guard.
Any adapter that returns the matched step preserves the boundary
unchanged.

### Base32 and Recovery Code compatibility

For the two sizes the codebase encodes, both libraries are byte-identical
to the current encoder: 10-byte and 20-byte inputs produce the same
unpadded uppercase output, decode round-trips, and the grouped Recovery
Code hashes are unchanged. Delegating encode therefore preserves the
Recovery Code format and stored-hash compatibility, with grouping,
hashing, rate limits, and secret storage staying in Auth.

For general RFC 4648 vectors the libraries are correct where the current
encoder is not: inputs that are not multiples of five bytes (`f`, `fo`,
`foo`, `foob`, `foobar`) lose their final character in the current
encoder, which its own comment limits to the 10- and 20-byte callers.
That latent edge is unreachable today and is recorded here rather than
fixed, because this issue leaves production code untouched.

### Enrollment URI compatibility

Both libraries parse the current enrollment URI to the same secret,
issuer, algorithm, digits, and period, and secrets encoded by any of the
three implementations verify under all three (an existing account keeps
working after a library change). Generated URIs differ only in form:
OTPAuth emits explicit `algorithm`, `digits`, and `period` parameters;
otplib omits them as defaults (authenticator apps apply SHA1/6/30) and
its parser returns lowercased algorithm names under a nested `params`
object.

### Node 22, ESM, footprint, and maintenance

|                                  | OTPAuth 9.6.0                                                                       | otplib 13.6.0                                                             |
| -------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| License                          | MIT                                                                                 | MIT                                                                       |
| Direct dependencies              | `@noble/hashes` 2.4.0                                                               | six `@otplib/*` packages at 13.6.0                                        |
| Installed subtree                | ~1.71 MB including `@noble/hashes` (multi-build dist; the Node ESM entry is ~34 KB) | ~2.19 MB across `otplib`, `@otplib/*`, `@scure/base`, and `@noble/hashes` |
| Weekly downloads (2026-12-02–08) | 4,656,584                                                                           | 5,719,820                                                                 |
| Module format                    | ESM-first with Node CJS builds                                                      | `type: module`, import/require exports                                    |
| Node range evidence              | `@noble/hashes` engines `>=20.19.0`; OTPAuth declares no engines                    | `@noble/hashes` as above; otplib packages declare no engines              |

Both projects published within days of the evaluation and are widely
downloaded; each has a single maintainer. otplib 13 is a recent major
rewrite, and the seconds-based tolerance is the kind of semantic that
churn introduces; OTPAuth's step-based window matches the existing
contract by construction.

## Recommendation

Retain the current implementation. Parity with either library requires
keeping the policy that matters — strict secret pre-check, three-step
counting with ambiguous-match refusal, constant-time comparison, matched
step return, Recovery Code grouping and hashing — and delegating only
token generation and base32 encoding. That saves roughly forty lines of
RFC-vector-tested code in exchange for a new dependency on the
authentication path, error-mapping work (otplib), and lenient-decode
guards (OTPAuth), with no capability the current code lacks: #586 step
claiming, enrollment URIs, and interop with already-enrolled secrets all
work today.

## Follow-up if a trigger fires

Adopt OTPAuth behind the generate-loop adapter, in a follow-up issue that
also carries the migration:

1. Keep the `[A-Z2-7]+` pre-check (tightened to the 32-char stored shape)
   before any library decode, and map malformed codes to invalid without
   catching storage errors.
2. Generate the -1/0/+1 tokens with OTPAuth, count matches with the
   existing `constantTimeEquals`, return the step only on exactly one
   match.
3. Delegate base32 encoding for secrets and Recovery Codes; keep grouping,
   hashing, and `randomBytes` sizing in Auth.
4. Keep the hand-written enrollment URI (both libraries already parse it),
   or switch generation only with a spec proving parameter parity.
5. Fix or keep the latent general-length base32 encoder edge explicitly:
   adopting the library removes it, retaining keeps it unreachable.

## Conflicts and limits

- The issue asks for Node 22 evidence; the evaluation host runs Node
  26.14.0 and no Node 22 binary was available, so compatibility rests on
  `engines` metadata and ESM import success rather than a Node 22 run.
- The ambiguous-match demonstration scans counters for the RFC secret
  (collision at 910737 after 910738 generations); it proves the semantic
  difference, not its frequency in production.
- Footprint figures are installed-directory sizes, which include source
  maps and unused builds; they rank the options but overstate runtime
  weight for both.
- The harness and its synthetic fixtures were local evaluation artifacts
  and are not committed; the results above are the recorded evidence.
