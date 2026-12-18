import { parseSiteQuotaGrantConfig, resolveGrantUrl } from '../shared/siteQuotaGrant.js';

/** Normalise a grant config for storage: validate, enforce same-origin, serialise. */
export function normalizeSiteQuotaGrantConfig(input: unknown, siteUrl: string): string | null {
  const config = parseSiteQuotaGrantConfig(input);
  if (!config || !config.enabled) return null;
  resolveGrantUrl(siteUrl, config.request.path);
  return JSON.stringify(config);
}

export function presentSiteQuotaGrantConfig(input: unknown): {
  quotaGrantConfig: ReturnType<typeof parseSiteQuotaGrantConfig>;
  quotaGrantConfigError?: string;
} {
  try { return { quotaGrantConfig: parseSiteQuotaGrantConfig(input) }; }
  catch { return { quotaGrantConfig: null, quotaGrantConfigError: '已存临时额度配置无效，请修正' }; }
}
