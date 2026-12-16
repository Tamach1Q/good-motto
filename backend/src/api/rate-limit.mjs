// Cloudflareのレート制限は拠点ごとの近似値。厳密な利用量上限には使わない。
export const RATE_LIMIT_BINDINGS = Object.freeze({
  login: 'LOGIN_RATE_LIMITER',
  people: 'PEOPLE_RATE_LIMITER',
  analyze: 'ANALYZE_RATE_LIMITER',
  post: 'POST_RATE_LIMITER',
});

export const RATE_LIMIT_WINDOW_SECONDS = 60;

// null は許可。設定不備やバインディングの障害時は503で保護対象を停止する。
export async function rateLimitStatus(env, bindingName, key) {
  const mode = env.RATE_LIMIT_MODE ??
    (env.ENV === 'development' ? 'off' : 'enforce');
  if (mode === 'off') return null;
  if (mode !== 'enforce' || !key) return 503;

  const limiter = env[bindingName];
  if (typeof limiter?.limit !== 'function') return 503;
  try {
    const result = await limiter.limit({ key });
    if (result?.success === true) return null;
    if (result?.success === false) return 429;
    return 503;
  } catch {
    return 503;
  }
}
