import { Cause, Clock, Duration, Effect, Schedule } from "effect"
import { MessageV2 } from "./message-v2"
import { iife } from "@/util/iife"
import { isRecord } from "@/util/record"

export type Err = ReturnType<typeof MessageV2.fromError>

export const GO_UPSELL_MESSAGE = "Free usage exceeded, subscribe to Go"
export const GO_UPSELL_URL = "https://opencode.ai/go"
export type RetryReason = "free_tier_limit" | "account_rate_limit" | (string & {})

export type Retryable = {
  message: string
  action?: {
    reason: RetryReason
    provider: string
    title: string
    message: string
    label: string
    link?: string
  }
}

export const RETRY_INITIAL_DELAY = 2000
export const RETRY_BACKOFF_FACTOR = 2
export const RETRY_MAX_DELAY_NO_HEADERS = 30_000 // 30 seconds
export const RETRY_MAX_DELAY = 2_147_483_647 // max 32-bit signed integer for setTimeout

function cap(ms: number) {
  return Math.min(ms, RETRY_MAX_DELAY)
}

function getErrorMessage(err: Err): string | undefined {
  if (!err) return undefined
  if ("data" in err && isRecord(err.data)) {
    const msg = err.data.message
    if (typeof msg === "string") return msg
    if (msg === undefined || msg === null) return ""
    return JSON.stringify(msg)
  }
  const msg = (err as Record<string, unknown>).message
  if (typeof msg === "string") return msg
  if (msg === undefined || msg === null) return undefined
  return JSON.stringify(msg)
}

type ErrorWithHeaders = { responseHeaders?: Record<string, string> }

function getResponseHeaders(error: Err): Record<string, string> | undefined {
  if (!error) return undefined
  if ("data" in error && isRecord(error.data)) {
    return (error.data as Record<string, unknown>).responseHeaders as Record<string, string> | undefined
  }
  return (error as ErrorWithHeaders).responseHeaders
}

export function delay(attempt: number, error?: Err) {
  if (error) {
    const headers = getResponseHeaders(error)
    if (headers) {
      const retryAfterMs = headers["retry-after-ms"]
      if (retryAfterMs) {
        const parsedMs = Number.parseFloat(retryAfterMs)
        if (!Number.isNaN(parsedMs)) {
          return cap(parsedMs)
        }
      }

      const retryAfter = headers["retry-after"]
      if (retryAfter) {
        const parsedSeconds = Number.parseFloat(retryAfter)
        if (!Number.isNaN(parsedSeconds)) {
          // convert seconds to milliseconds
          return cap(Math.ceil(parsedSeconds * 1000))
        }
        // Try parsing as HTTP date format
        const parsed = Date.parse(retryAfter) - Date.now()
        if (!Number.isNaN(parsed) && parsed > 0) {
          return cap(Math.ceil(parsed))
        }
      }

      return cap(RETRY_INITIAL_DELAY * Math.pow(RETRY_BACKOFF_FACTOR, attempt - 1))
    }
  }

  return cap(Math.min(RETRY_INITIAL_DELAY * Math.pow(RETRY_BACKOFF_FACTOR, attempt - 1), RETRY_MAX_DELAY_NO_HEADERS))
}

type APIErrorData = {
  message: string
  statusCode?: number
  isRetryable: boolean
  responseBody?: string
  responseHeaders?: Record<string, string>
  metadata?: Record<string, string>
}

function asAPIErrorData(error: Err): APIErrorData | undefined {
  if (!error) return undefined
  if ("data" in error && isRecord(error.data)) {
    const d = error.data as Record<string, unknown>
    const msg = d.message
    return {
      message: typeof msg === "string" ? msg : msg === undefined || msg === null ? "" : JSON.stringify(msg),
      statusCode: d.statusCode as number | undefined,
      isRetryable: d.isRetryable === true,
      responseBody: d.responseBody as string | undefined,
      responseHeaders: d.responseHeaders as Record<string, string> | undefined,
      metadata: d.metadata as Record<string, string> | undefined,
    }
  }
  return error as unknown as APIErrorData
}

function isNamed(error: Err, name: string): boolean {
  return !!error && "name" in error && typeof error.name === "string" && error.name === name
}

export function retryable(error: Err, provider: string) {
  // context overflow errors should not be retried
  if (isNamed(error, "ContextOverflowError")) return undefined
  const apiErr = asAPIErrorData(error)
  if (apiErr) {
    const status = apiErr.statusCode
    // 5xx errors are transient server failures and should always be retried,
    // even when the provider SDK doesn't explicitly mark them as retryable.
    // When status is undefined this isn't a real API response — fall through
    // to the text-message heuristics below.
    if (!apiErr.isRetryable) {
      if (status === undefined) {
        // Not a real API response — fall through to text heuristics
      } else if (status < 500) {
        return undefined
      }
      // status >= 500: continue (5xx override)
    }
    // For real API responses (statusCode present or explicitly retryable) return
    // the message directly. Non-API errors (statusCode === undefined, not retryable)
    // should fall through to the text/JSON heuristics below.
    if (status !== undefined || apiErr.isRetryable) {
      if (apiErr.responseBody?.includes("FreeUsageLimitError")) {
        return {
          message: GO_UPSELL_MESSAGE,
          action: {
            reason: "free_tier_limit",
            provider,
            title: "Free limit reached",
            message:
              "Subscribe to OpenCode Go for reliable access to the best open-source models, starting at $5/month.",
            label: "subscribe",
            link: GO_UPSELL_URL,
          },
        }
      }
      if (apiErr.responseBody?.includes("GoUsageLimitError")) {
        const body = parseJSON(apiErr.responseBody)
        const workspace = str(body?.metadata?.workspace)
        const limitName = str(body?.metadata?.limitName)
        const retryAfter = num(apiErr.responseHeaders?.["retry-after"])
        const resetIn = iife(() => {
          if (retryAfter === undefined) return ""
          const seconds = Math.max(0, Math.ceil(retryAfter))
          const days = Math.floor(seconds / 86_400)
          const hours = Math.floor((seconds % 86_400) / 3_600)
          const minutes = Math.ceil((seconds % 3_600) / 60)
          const unit = (value: number, name: string) => `${value} ${name}${value === 1 ? "" : "s"}`

          if (days > 0) return hours > 0 ? `${unit(days, "day")} ${unit(hours, "hour")}` : unit(days, "day")
          if (hours > 0) return minutes > 0 ? `${unit(hours, "hour")} ${unit(minutes, "minute")}` : unit(hours, "hour")
          return minutes > 0 ? unit(minutes, "minute") : "less than a minute"
        })

        const message = `${limitName ? `${limitName} usage limit` : "Usage limit"} reached. It will reset in ${resetIn}. To continue using this model now, enable usage from your available balance`

        const link = `https://opencode.ai/workspace/${workspace}/go`
        return {
          message: `${message} - ${link}`,
          action: {
            reason: "account_rate_limit",
            provider,
            title: "Go limit reached",
            message,
            label: "open settings",
            link,
          },
        }
      }

      // Quota/insufficient-balance errors must not be retried by the policy —
      // retrying the same model will never resolve. Return undefined so the
      // schedule stops and the error falls through to the model-fallback path.
      if (
        apiErr.responseBody?.toLowerCase().includes("insufficient balance") ||
        apiErr.responseBody?.toLowerCase().includes("insufficient_credits") ||
        apiErr.responseBody?.toLowerCase().includes("quota exceeded") ||
        apiErr.responseBody?.toLowerCase().includes("quota_exceeded") ||
        (apiErr.responseBody?.toLowerCase().includes("billing") &&
          apiErr.responseBody?.toLowerCase().includes("exceeded")) ||
        apiErr.message?.toLowerCase().includes("insufficient balance") ||
        apiErr.message?.toLowerCase().includes("quota exceeded") ||
        apiErr.message?.toLowerCase().includes("out of credits")
      ) {
        return undefined
      }
      const apiMsg = apiErr.message
      const lowerApiMsg = apiMsg?.toLowerCase() ?? ""
      return {
        message: lowerApiMsg.includes("overloaded") ? "Provider is overloaded" : (apiMsg ?? ""),
      }
    }
  }

  // Check for rate limit patterns in plain text error messages
  const msg = getErrorMessage(error)
  if (typeof msg === "string") {
    const lower = msg.toLowerCase()
    if (
      lower.includes("rate increased too quickly") ||
      lower.includes("rate limit") ||
      lower.includes("too many requests") ||
      lower.includes("worker local total request limit reached") ||
      lower.includes("service temporarily overloaded")
    ) {
      return { message: msg }
    }
  }

  const json = parseJSON(msg)
  if (!json || typeof json !== "object") return undefined
  const code = typeof json.code === "string" ? json.code : ""

  if (json.type === "error" && json.error?.type === "too_many_requests") {
    return { message: "Too Many Requests" }
  }
  if (code.includes("exhausted") || code.includes("unavailable")) {
    return { message: "Provider is overloaded" }
  }
  if (json.type === "error" && typeof json.error?.code === "string" && json.error.code.includes("rate_limit")) {
    return { message: "Rate Limited" }
  }
  return undefined
}

function str(value: unknown) {
  if (value === undefined || value === null) return ""
  if (typeof value === "string") return value
  return JSON.stringify(value)
}

function num(value: unknown) {
  const parsed = Number.parseFloat(str(value))
  if (Number.isNaN(parsed)) return undefined
  return parsed
}

function parseJSON(value: unknown) {
  return iife(() => {
    try {
      if (typeof value !== "string") return undefined
      return JSON.parse(value)
    } catch {
      return undefined
    }
  })
}

export function policy(opts: {
  provider: string
  parse: (error: unknown) => Err
  set: (input: { attempt: number; message: string; action?: Retryable["action"]; next: number }) => Effect.Effect<void>
}) {
  return Schedule.fromStepWithMetadata(
    Effect.succeed((meta: Schedule.InputMetadata<unknown>) => {
      if (isBreakerOpen(opts.provider)) return Cause.done(meta.attempt)
      const error = opts.parse(meta.input)
      const retry = retryable(error, opts.provider)
      if (!retry) return Cause.done(meta.attempt)
      recordBreakerFailure(opts.provider)
      return Effect.gen(function* () {
        const wait = delay(meta.attempt, error)
        const now = yield* Clock.currentTimeMillis
        yield* opts.set({
          attempt: meta.attempt,
          message: retry.message,
          action: retry.action,
          next: now + wait,
        })
        return [meta.attempt, Duration.millis(wait)] as [number, Duration.Duration]
      })
    }),
  )
}

const BREAKER_THRESHOLD = 5
const BREAKER_COOLDOWN_MS = 60_000
const BREAKER_MAX_PROVIDERS = 100

const breakerState = new Map<string, number[]>()

function pruneBreaker(provider: string, now: number): number[] {
  const kept = (breakerState.get(provider) ?? []).filter((t) => now - t < BREAKER_COOLDOWN_MS)
  if (kept.length === 0) breakerState.delete(provider)
  else breakerState.set(provider, kept)
  return kept
}

export function isBreakerOpen(provider: string, now = Date.now()): boolean {
  return pruneBreaker(provider, now).length >= BREAKER_THRESHOLD
}

export function recordBreakerFailure(provider: string, now = Date.now()): void {
  const failures = pruneBreaker(provider, now)
  if (!breakerState.has(provider) && breakerState.size >= BREAKER_MAX_PROVIDERS) {
    const oldest = breakerState.keys().next()
    if (!oldest.done) breakerState.delete(oldest.value)
  }
  breakerState.set(provider, [...failures, now])
}

export function recordBreakerSuccess(provider: string): void {
  breakerState.delete(provider)
}

export * as SessionRetry from "./retry"
