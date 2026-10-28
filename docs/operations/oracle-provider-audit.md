# Oracle provider audit

> **Retired — documentation reconciled 2026-10-27.** Oracle provider routing, verification,
> ledgers and the audit command described below are historical and no longer available. Preserve
> this original procedure as an evidence record; do not use it to configure the current app.
> [Optional Gemini review](../features/keeper-ai-review.md) is a separate default-disabled,
> explicitly requested capability, not restoration of Oracle or automated report/care generation.

Use the provider audit to answer three separate questions without spending provider requests:

1. Is the provider configured?
2. Did its configured model pass separate text and synthetic-image checks?
3. Has it succeeded on production vision traffic?

Run the read-only audit:

```bash
NOTES_DIR=/path/to/terrarium-notes npm run audit:oracle-providers
```

The command reads the normalized public settings shape and sanitized Oracle ledger data. It does
not migrate settings, write files, call providers, print
keys, or include prompts, responses, images, resident details, or terrarium identifiers.

## Evidence levels

| Level | Meaning |
| --- | --- |
| `not_configured` | Required model/credentials are missing or the provider is disabled. |
| `configured` | Configuration exists, but no successful capability evidence exists. |
| `text_only` | Text is verified; image input is not verified. |
| `stored_vision_verification` | Saved text and image checks passed for the current configuration. |
| `synthetic_vision` | A recent deterministic synthetic-image capability check passed. |
| `production_vision` | At least one recent non-capability `vision` request succeeded. |
| `production_vision_degraded` | Production vision succeeded, but fewer than half of recent attempts passed. |
| `production_vision_failed` | Recent production vision attempts exist, but none succeeded. |

Capability checks and production traffic are intentionally separate. A provider can pass the red
fixture and still have no production evidence. Budget/minimum-interval skips are not counted as
provider failures.

## Safe live verification

Provider tests reuse saved text and vision results while the enabled state, key revision, model,
effort, and account configuration remain unchanged. A forced test makes no more than one text and
one synthetic-image inference request for that provider. Automatic reverification processes only
one pending provider per pass to prevent a startup burst.

The vision fixture is a deterministic 32x32 red PNG. It contains no terrarium data. API providers
receive it through their production adapter; Agy and Copilot CLI receive a temporary mode-0600 file
and must inspect it with their image-viewing tool. A text-only CLI response no longer proves vision.
Existing proven CLI vision evidence is preserved; managed API reverification does not spend CLI
requests.

Do not raise provider budgets or bypass rate limits to finish a matrix. Stop on quota/rate-limit
responses and leave untested providers pending.

## Degradation and circuit breaking

Provider degradation never triggers aggressive health-check traffic:

- rate limits pause the provider for five minutes;
- quota exhaustion pauses it for fifteen minutes;
- transient network/provider availability failures pause it for five minutes;
- authentication, model-capability, token-limit, and image-shaping failures open a 24-hour
  `action_required` circuit.

A successful production retry clears that task's circuit. A successful explicit capability test
clears all circuits for the provider after credentials, model selection, or payload handling have
been corrected.

## Provider image contracts

| Provider | Contract |
| --- | --- |
| Gemini | Native Gemini `inlineData` image part. |
| Cloudflare Workers AI | OpenAI-compatible nested `image_url.url`. |
| NVIDIA hosted NIM | OpenAI-compatible nested `image_url.url`. |
| GitHub Models | OpenAI-compatible nested `image_url.url`; configured model must pass the fixture. |
| Mistral | `image_url` is the data-URI string itself; new installs default to `mistral-small-latest`. |
| Cerebras | OpenAI-compatible nested `image_url.url`; the data URI satisfies its no-external-URL preview constraint. |
| OpenRouter | OpenAI-compatible nested `image_url.url`; discovery must report text output and image input for the selected model. |
| Agy CLI | Temporary synthetic file inspected through the CLI tool path; verification is empirical. |
| Copilot CLI | Temporary synthetic file inspected through the CLI tool path; verification is empirical. |

An unavailable, retired, or text-only OpenRouter model is rejected before inference. Save a
different model and rerun the explicit provider test.

GitHub Models production retries use a provider-specific maximum dimension of 1024 px and a
768 KiB byte ceiling. This avoids the repeated image-size rejection observed with otherwise
byte-compliant 1600 px derivatives.
