/**
 * Provider error classification (shared heuristic with the onboarding wizard's
 * `classify_gemini_error` in paglaai_onboard.py). Keep both in sync.
 *
 * Kind vocabulary:
 *   invalid_key           -> the key itself is rejected (401/400 "API key not valid")
 *   key_type_unsupported  -> Gemini "standard"/unrestricted key (rejected since
 *                            Jun 19 2026; all Standard keys ~Sept 2026)
 *   permission            -> 403, token lacks a required scope
 *   rate_limit            -> 429
 *   quota                 -> reserved for explicit quota-exhaustion bodies
 *   server                -> 5xx
 *   other                 -> anything else
 */

export type ProviderErrorKind =
  | "invalid_key"
  | "key_type_unsupported"
  | "permission"
  | "rate_limit"
  | "quota"
  | "server"
  | "other";

const STANDARD_KEY_RE =
  /\bstandard(?:[\s-]+[\w-]+){0,3}[\s-]+keys?\b|\bkeys?(?:[\s-]+[\w-]+){0,3}[\s-]+standard\b/;

export function classifyProviderError(provider: string, status: number, body: string): ProviderErrorKind {
  if (status === 429) return "rate_limit";
  if (status >= 500) return "server";
  if (status === 401) return "invalid_key";
  if (status === 403) return "permission";

  const low = body.toLowerCase();
  if (status === 400 && provider === "gemini") {
    if (low.includes("api key not valid") || low.includes("invalid api key")) return "invalid_key";
    if (
      STANDARD_KEY_RE.test(low) ||
      low.includes("unrestricted") ||
      low.includes("key_type") ||
      low.includes("key type") ||
      low.includes("auth key") ||
      low.includes("apikey type") ||
      low.includes("api key type")
    ) {
      return "key_type_unsupported";
    }
    return "other";
  }
  if (status === 400) {
    if (
      low.includes("unauthorized") ||
      low.includes("invalid api key") ||
      low.includes("invalid_api_key") ||
      low.includes("incorrect api key") ||
      low.includes("api key not valid") ||
      low.includes("api key expired") ||
      low.includes("api key revoked") ||
      low.includes("api key disabled") ||
      low.includes("invalid authentication") ||
      low.includes("authentication failed") ||
      low.includes("invalid credentials") ||
      low.includes("invalid token") ||
      low.includes("token expired") ||
      low.includes("token revoked")
    ) {
      return "invalid_key";
    }
    return "other";
  }
  return "other";
}
