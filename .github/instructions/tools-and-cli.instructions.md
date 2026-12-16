---
applyTo: "tools/**/*.js,scripts/**/*.js"
---

# Tools and CLI instructions

Apply each fail-closed operational rule below only where the diff implements that capability (full CLI argv parsing, report serialization, interactive/cancellable I/O, or hardware/session cleanup) under `tools/` and `scripts/`; do not flag narrow pure helpers for capabilities outside their scope:

- **Fail-closed CLI flag parsing:** Reject inline values on presence-only safety flags (for example, `--apply=false` must fail closed and never coerce to `true`). Pre-scan forbidden password/secret flags before consuming option values so attached forms such as `--opt -pSECRET` cannot slip through. Never echo unrecognized or attached option tokens in error output or diagnostics.
- **Pre-serialization structured redaction & leak canaries:** Redact structured data *before* serialization — never rely on post-hoc regex redaction after `JSON.stringify()`. Enforce a fail-closed leak canary over emitted output covering IPv4, IPv6 (including scoped `fe80::...%iface`), MAC addresses, serial numbers, device IDs, local filesystem paths, HTTP Digest headers, and passwords.
- **Cancellable I/O & pre-dispatch abort guards:** Wire `AbortSignal`, `SIGINT`/`SIGTERM`, and stdin/TTY EOF into every interactive prompt, wait, and poll loop. Use cancellable non-blocking TTY reads rather than blocking reads that strand cleanup. Re-check abort/cancel state immediately before every mutating or hardware-energizing write. In `--json` mode, send interactive prompts strictly to `stderr` so `stdout` stays valid JSON.
- **Fault-isolated cleanup/disarm & strict verdicts:** Isolate failures per cleanup step so a failed status read, schedule listing, or scratch-store read never skips relay OFF, disarm, or credential removal. Surface sanitized cleanup warnings even if report persistence throws. Fail the overall verdict on any cleanup failure, missing required evidence (exact firmware, physical listing, real observed edges), or non-`0700` output directory.
- **Pinned identity & session-scoped cleanup:** Pin device reconnects to the preflight-verified device identity and restrict cleanup strictly to resources created during the current session.
