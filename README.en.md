# dsh-retry

[中文](README.md)

A Host plugin for DeepSeekRuntime (DSH) `0.3.0-rc.1` and other releases in the same series that retries failed model requests according to ordered error-code rules, with an independent retry budget for every matched code.

## Features

- **One, several, or every error code** — each rule's `match` accepts a single code, an array of codes, or small glob patterns (`*`, `?`). `"*"` matches every code.
- **Independent per-code budgets** — when one rule matches several codes, each code gets its own `retries` budget. Counts are never shared between codes.
- **Includes `retry=false` failures** — once a code matches, the plugin ignores upstream `retry=false` / `retryable=false` flags and the provider's `retryPolicy.retryableCodes`. Even codes the provider policy considers non-retryable are retried as configured.
- **Claims matched codes; exhaustion is final** — the listener is prepended before DSH's built-in `dsh-llm-retry` executor. When a matched code's budget is exhausted, recovery stops instead of falling through to the built-in retry or a later rule.
- **Durable and visible** — each scheduled attempt appends a standard `llm/retry` record before the wait and `llm/retry-started` before the request is reissued. The existing DSH chat UI shows the countdown and retry counts.
- **Reload-safe counters** — counts per `turn/step + code` are folded from durable `llm/retry` records, so plugin hot-reload or session resume does not forget spent budget. A new step or turn starts fresh.

## Configuration

The config lives on the `dsh-retry` plugin row. Omitted fields take their defaults.

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | When `false`, every failure is passed downstream unchanged. |
| `rules` | see defaults below | Ordered list of rules. |
| `rules[].match` | required | One code string, or a non-empty array of strings. Each string is an exact error code or a glob: `*` matches any run of characters including none, `?` matches exactly one. `"*"` matches all codes. Case-sensitive and anchored to the full code. |
| `rules[].retries` | required | Non-negative safe integer: automatic retries after the first failed request. `0` forbids retries for a matched code. |
| `backoff.initialDelayMs` | `500` | First local backoff delay in milliseconds; `0` is allowed. |
| `backoff.maxDelayMs` | `10000` | Local backoff cap and maximum accepted provider `Retry-After`. |
| `backoff.jitterRatio` | `0.1` | Symmetric jitter ratio in `0..1`. |
| `fallback` | `"downstream"` | What happens when no rule matches: `"downstream"` delegates to later recovery listeners including built-in `dsh-llm-retry`; `"stop"` ends recovery immediately. |

Default rules:

```yaml
rules:
  - match: "*"
    retries: 3
```

By default **every error code** matches: each code independently gets up to three automatic retries, with budgets never shared across codes. Because `"*"` matches every code, the default configuration never reaches `fallback`.

### Full example (advanced per-code configuration)

Override the plugin row in the profile's user patch. A patch replaces the whole `config`, while the schema still fills omitted fields with defaults.

```yaml
- id: dsh-retry
  config:
    enabled: true
    rules:
      # One code: at most five automatic retries.
      - match: RATE_LIMIT
        retries: 5

      # Several codes: each gets its own budget of three retries.
      - match: [SERVER, TIMEOUT, TRANSPORT, STREAM_CLOSED]
        retries: 3

      # Glob: every HTTP_* code gets up to two retries independently.
      - match: "HTTP_*"
        retries: 2

      # Normally non-retryable codes can be retried explicitly too.
      - match: [AUTH, QUOTA]
        retries: 1

      # Catch-all: match everything else but retry zero times (and stop).
      - match: "*"
        retries: 0

    backoff:
      initialDelayMs: 500
      maxDelayMs: 10000
      jitterRatio: 0.1
    fallback: downstream
```

> Quote `"*"` in YAML; an unquoted `*` is an alias token.
>
> The catch-all above means `fallback` is never reached. Remove it and keep `fallback: downstream` to let DSH's built-in executor handle codes not listed in earlier rules; remove it and set `fallback: stop` to fail all unlisted codes immediately.

Rules are evaluated in order and **the first matching rule wins**. Put exact or narrow patterns first and `"*"` last. Each matched code keeps its own counter: spending `SERVER` retries never consumes `TIMEOUT` retries.

## Behavior

### Counting

`retries: N` allows at most N additional requests after the first failure. With `RATE_LIMIT: 2`, the initial failure schedules retry 1, the next failure schedules retry 2, and the third `RATE_LIMIT` failure ends the turn without consulting downstream recovery. If the error switches to `SERVER`, `SERVER` starts from its own budget while `RATE_LIMIT`'s spent count is preserved. Each code has its own retry chain and `retryId`; `retry` starts at 1 for that code and increments per retry.

### Backoff and Retry-After

- Local delay for the nth retry of a code is `min(initialDelayMs × 2^(n-1), maxDelayMs)` with symmetric jitter `1 - jitterRatio + 2 × jitterRatio × random()`, clamped to `maxDelayMs`.
- A positive `providerRetryAfterMs` no greater than `maxDelayMs` is used directly; otherwise local backoff applies.
- Cancellation or plugin disposal aborts the wait immediately. No `llm/retry-started` record or retry decision is produced.

### Relationship with built-in `dsh-llm-retry`

- The plugin registers with `{ prepend: true }`, so matched codes reach this policy before the built-in executor.
- A matched code is owned exclusively by this plugin. Even with budget `0` or after exhaustion, `next()` is not called, so neither the built-in normal mode nor always mode retries it.
- Unmatched codes follow `fallback`: `downstream` calls `next()` so built-in and other listeners run normally; `stop` does not call `next()`.
- Other prepended plugins can affect final ordering. Use `fallback: stop` if unmatched codes must also stop.
- `enabled: false` always calls `next()` and leaves built-in behavior unchanged.

### Upstream `retry=false` / non-retryable codes

The `agent/request-error` payload carries `failure.code`, `failure.message`, optional `failure.status`, and the provider's resolved `retryPolicy`. This plugin matches only `failure.code`; it does not filter by `retryPolicy.retryableCodes`, `retryPolicy.maxRetries`, or `retryPolicy.mode`. Therefore a failure still retries when its code matches even if:

- the failure object carries `retry: false` or `retryable: false`;
- the provider policy is `normal` and the code is absent from `retryableCodes`;
- the built-in executor would have failed immediately for `AUTH`, `QUOTA`, `HTTP_418`, or any custom code.

This intentionally bypasses provider safety choices. Only retry errors that can actually recover; retrying permanent failures still ends in failure and incurs additional billing.

### Scope and limitations

- Only agent-loop model request failures (`agent/request-error`) are handled. Direct `ctx.llm.stream()` calls and tool execution failures are not.
- Every retry is another billed provider request.
- Counts apply only within the current step and reset at a new step or turn. They come from durable `llm/retry` records; no extra storage is written.
- Matching supports exact codes and the small glob dialect above, not regular expressions.
- `llm/retry` records scheduling. Later `assistant/message`, `step/end`, or `turn/end` events establish success, exhaustion, or cancellation.
- Other built-in recovery listeners (context compaction, image offload) share `agent/request-error`. Listing their dedicated codes such as `CONTEXT_WINDOW_EXCEEDED` or `IMAGE_OFFLOAD_REQUIRED` makes this plugin claim and reissue the original request first; avoid that unless you intentionally override those mechanisms.

## Installation

This plugin is a DSH bundle named `dsh-retry` with `engines.dsh: ^0.3.0-rc.1`. Its bundle patch inserts the Host row `dsh-retry` and installation adds it to the profile's bundle list automatically.

### Install from GitHub with `dsh plugin`

Requires `git` and `pnpm` on `PATH`. Replace `<profile>` with the target profile (for example `web`, `desktop`, `tui`, or `headless`):

```bash
# GitHub shorthand
dsh plugin --profile <profile> add github:killcerr/dsh-retry

# Or the full repository URL
dsh plugin --profile <profile> add https://github.com/killcerr/dsh-retry
```

- The default branch's latest commit is installed and its exact commit is recorded in the profile's `pnpm-lock.yaml`.
- Private repositories require Git credentials that can read the repository (for example after `gh auth login`).
- Pin a commit by appending it to the spec: `dsh plugin --profile <profile> add 'github:killcerr/dsh-retry#<commit>'`.
- DSH adds `dsh-retry` to the profile's `dsh.profile.bundles` automatically; restart DSH or start a new session to load it.
- Uninstall with `dsh plugin --profile <profile> remove dsh-retry`. If you overrode the `dsh-retry` row in the profile's user patch, remove that entry too.

### Local installation

Install from DSH's **Plugins** page with **Add plugin** and select this directory, or through `plugin_manager` with the local directory. During development you can also run:

```bash
dsh plugin --profile <profile> add link:/absolute/path/to/dsh-retry
```

Out of the box, `match: "*"` retries every error code independently up to three times. Override the `dsh-retry` row's `config` in the profile patch to change rules without editing source.

## Development

Requires Node.js 22.19 or newer.

```powershell
npm install
npm test
npm run check
```

Tests cover schema and defensive validation, exact/multi/all/glob matching, first-match priority, independent per-code counts, exhaustion, fallback, retrying `retry=false` and non-retryable policies, backoff/jitter/Retry-After, cancellation, disposal, durable counters across reload, and standard `llm/retry` / `llm/retry-started` records.

## License

[MIT](LICENSE)
