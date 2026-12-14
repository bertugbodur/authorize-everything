/**
 * Names of the quirk modules registered in the core (handoff §4.3).
 * Recipes may only reference these names; the implementations arrive in later phases.
 * Adding a name here requires a code-reviewed quirk module plus tests.
 */
export const QUIRK_NAMES = [
  "meta_fb_exchange",
  "instagram_refresh",
  "meta_token_debug",
  "meta_rate_limit",
  "oauth2_standard_refresh",
] as const;

export type QuirkName = (typeof QUIRK_NAMES)[number];

const DAY = 24 * 60 * 60 * 1000;

/**
 * Providers whose access token is also the credential used to renew it (no separate refresh token).
 * Once such a token has expired it cannot be renewed any more, so its expiry date is the real deadline,
 * and renewing starts well before it (a week) so a user who only calls now and then does not lose it.
 */
export const SELF_RENEWING: Partial<Record<QuirkName, { marginMs: number }>> = {
  meta_fb_exchange: { marginMs: 7 * DAY },
  instagram_refresh: { marginMs: 7 * DAY },
};

export const isSelfRenewing = (strategy: string | undefined): boolean => Boolean(strategy && strategy in SELF_RENEWING);
