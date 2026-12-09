import { RATE_LIMIT_BINDINGS } from '../../src/api/rate-limit.mjs';

// 外部のCloudflare通信を行わず、既存の認証・結合テストの対象を維持する。
export function allowRateLimits() {
  return Object.fromEntries(Object.values(RATE_LIMIT_BINDINGS).map(name => [
    name, { limit: async () => ({ success: true }) },
  ]));
}
