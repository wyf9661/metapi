import { describe, expect, it } from 'vitest';
import {
  isModelScopedRuntimeFailure,
  isProtocolRuntimeFailure,
  isCredentialInvalidFailure,
  isTransientSiteRuntimeFailure,
  isUsageLimitRateLimitFailure,
  isValidationRuntimeFailure,
  isWafBlockedRuntimeFailure,
  matchesAnyPattern,
  resolveSiteRuntimeFailurePenalty,
  shouldExcludeSiteForRequestFailure,
  SITE_TRANSIENT_FAILURE_PATTERNS,
  classifyProxyFailure,
  buildProxyFailureDisposition,
  isLowValueFailoverFailureClass,
  shouldAbortSameSiteEndpointForFailure,
} from './siteFailureClassification.js';
import { config } from '../config.js';

describe('siteFailureClassification', () => {
  it.each([
    'quota exceeded',
    'insufficient quota',
    '额度已用尽（费用 0.666261 / 0.5）。请先在首页用 LDC 兑换额度后重试',
  ])('treats HTTP 429 balance exhaustion as provider quota, not a temporary rate limit: %s', (errorText) => {
    const context = { status: 429, errorText };
    expect(buildProxyFailureDisposition(context)).toMatchObject({
      class: 'quota_or_credit', retryChannel: true, cascadeEndpoint: false, cooldownScope: 'credential',
    });
    expect(isUsageLimitRateLimitFailure(context)).toBe(false);
  });

  it('classifies a short-window rate limit as capacity, even when wrapped in 5xx', () => {
    // "Your requests to gpt-6.1-sol ... in eastus2 have exceeded token rate limit."
    const real = 'Your requests to gpt-6.1-sol for gpt-6.1-sol in eastus2 have exceeded token rate limit.';
    const disposition = buildProxyFailureDisposition({ status: 502, errorText: real, modelName: 'gpt-6.1-sol' });
    expect(disposition).toMatchObject({
      class: 'minute_rate_limit',
      retryChannel: true,
      retrySameChannelAfterWait: true,
      // Recorded as a short congestion cooldown, but the site's health score
      // keeps its normal path (penalty lowered above) — capacity is not outage.
      cooldownScope: 'channel_model',
    });
    // Not a site outage: the sibling account on the same site is the cheapest
    // recovery, so the site must stay usable and the session keeps its affinity.
    expect(shouldExcludeSiteForRequestFailure({ status: 502, errorText: real })).toBe(false);
    expect(disposition.clearSticky).toBe(false);
    expect(disposition.clearLastSuccess).toBe(false);
    expect(isLowValueFailoverFailureClass('minute_rate_limit')).toBe(false);
  });

  it.each([
    'You have reached the request limit: maximum 10 requests in 1 minutes',
    'maximum 200 tokens in 1 minute',
  ])('uses the minute-capacity recovery for bounded one-minute limits: %s', (errorText) => {
    expect(buildProxyFailureDisposition({ status: 429, errorText })).toMatchObject({
      class: 'minute_rate_limit', retrySameChannelAfterWait: true,
      cooldownScope: 'channel_model', clearSticky: false,
    });
    expect(isUsageLimitRateLimitFailure({ status: 429, errorText })).toBe(false);
  });

  it.each(['maximum 10 requests in 5 minutes', 'maximum 10 requests in 1 hour'])('does not treat a longer window as minute capacity: %s', (errorText) => {
    expect(classifyProxyFailure({ status: 429, errorText }).class).not.toBe('minute_rate_limit');
  });

  it('scopes a peer-reported 408 first-byte timeout to the channel, not the whole site', () => {
    // 对端 metapi 把它自己的首字哨兵当响应体回来时，这条 408 说的是「这一跳的线路慢」，
    // 8 秒内就给了结论；整站排除会把同站其它健康渠道一起拉黑，请求只剩低质站点。
    const peerTimeout = 'Upstream returned HTTP 408: first byte timeout (8s)';
    expect(shouldExcludeSiteForRequestFailure({ status: 408, errorText: peerTimeout })).toBe(false);
    // 本机哨兵意味着已在这一站等满一整段窗口，换站才是正确动作。
    expect(shouldExcludeSiteForRequestFailure({ status: 408, errorText: 'first byte timeout (60s)' })).toBe(true);
  });

  it('keeps quota, credential and plain 5xx states out of the short-window class', () => {
    for (const [status, errorText] of [
      [502, 'Bad gateway'],
      [401, 'invalid api key'],
      [429, 'quota exceeded'],
      [400, 'This model\'s maximum context length is 128000 tokens'],
      [429, 'usage_limit_reached'],
    ] as const) {
      expect(classifyProxyFailure({ status, errorText }).class).not.toBe('minute_rate_limit');
    }
  });

  it('builds one disposition for retry and health mutation consumers', () => {
    expect(buildProxyFailureDisposition({
      status: 400,
      errorText: 'invalid request body',
    })).toMatchObject({
      class: 'request_validation',
      retryAction: 'terminal',
      retryChannel: false,
      cooldownScope: 'none',
      incrementFailure: false,
      clearSticky: false,
      clearLastSuccess: false,
    });

    expect(buildProxyFailureDisposition({
      status: 404,
      errorText: 'unsupported model: gpt-5',
    })).toMatchObject({
      class: 'model_unsupported',
      retryAction: 'failover_channel',
      cooldownScope: 'channel_model',
      incrementFailure: true,
      clearSticky: true,
    });

    expect(buildProxyFailureDisposition({
      status: 403,
      errorText: 'This organization has been disabled.',
    })).toMatchObject({
      class: 'credential_invalid',
      retryAction: 'terminal',
      cooldownScope: 'credential',
      incrementFailure: true,
      clearSticky: true,
      clearLastSuccess: true,
    });
  });

  it('records a light failure for local channel capacity so the router avoids it', () => {
    // A saturated channel ("Channel busy") must leave a failure mark: with
    // cooldownScope 'none' the router skipped recordFailure entirely, so the
    // very next request picked the same saturated channel again.
    expect(buildProxyFailureDisposition({
      status: 503,
      errorText: 'Channel busy: no session slot available',
    })).toMatchObject({
      class: 'local_capacity',
      retryAction: 'failover_channel',
      retryChannel: true,
      cooldownScope: 'channel_model',
      incrementFailure: true,
      clearSticky: true,
      clearLastSuccess: true,
    });
  });

  it('matchesAnyPattern handles empty / whitespace input', () => {
    expect(matchesAnyPattern([/x/], '')).toBe(false);
    expect(matchesAnyPattern([/x/], '   ')).toBe(false);
    expect(matchesAnyPattern([/x/], 'axb')).toBe(true);
  });

  it('detects temporary usage limits only on 429 without confusing quota exhaustion', () => {
    expect(isUsageLimitRateLimitFailure({ status: 429, errorText: 'usage_limit_reached' })).toBe(true);
    expect(isUsageLimitRateLimitFailure({ status: 500, errorText: 'usage_limit_reached' })).toBe(false);
    expect(isUsageLimitRateLimitFailure({ status: 429, errorText: 'random' })).toBe(false);
    expect(isUsageLimitRateLimitFailure({ status: 429, errorText: 'quota exceeded' })).toBe(false);
  });

  it('classifies model / protocol / validation failures', () => {
    expect(isModelScopedRuntimeFailure({ errorText: 'unsupported model' })).toBe(true);
    expect(isModelScopedRuntimeFailure({ errorText: '不支持所选模型' })).toBe(true);
    expect(isModelScopedRuntimeFailure({ errorText: 'Model "gpt-5.6-luna" is not supported by any configured account in this group' })).toBe(true);
    expect(isProtocolRuntimeFailure({ errorText: 'please use /v1/responses' })).toBe(true);
    expect(isValidationRuntimeFailure({ errorText: 'invalid request body' })).toBe(true);
  });

  it('classifies a per-conversation turn limit as failover-eligible without health damage', () => {
    // Real production text (星驰API): a per-CONVERSATION state cap, not site
    // health and not a token-window overflow. Retry must switch SITE (sibling
    // channels share the conversation), skip same-site endpoint thrash, and
    // leave no cooldown / health penalty behind.
    const turnLimit = '当前会话模型已回复 105 轮，达到上限（105 model turns）。建议新开会话，或输入 /compact 压缩上下文，或输入 /new 开启新会话';
    const decision = classifyProxyFailure({ status: 400, errorText: turnLimit });
    expect(decision).toMatchObject({
      class: 'conversation_turn_limit',
      retryChannel: true,
      cascadeEndpoint: false,
      cooldownScope: 'none',
    });
    expect(buildProxyFailureDisposition({ status: 400, errorText: turnLimit })).toMatchObject({
      class: 'conversation_turn_limit',
      retryAction: 'failover_channel',
      incrementFailure: false,
      clearSticky: false,
      clearLastSuccess: false,
    });
    // Sibling channels of the same site share the conversation state: the
    // retry must not re-enter this site with the same conversation.
    expect(shouldExcludeSiteForRequestFailure({ status: 400, errorText: turnLimit })).toBe(true);
    // The request-level failure must not stall the failover streak.
    expect(isLowValueFailoverFailureClass('conversation_turn_limit')).toBe(false);
  });

  it('does not mistake turn mentions without a limit, or token limits, for a conversation turn cap', () => {
    expect(classifyProxyFailure({ status: 400, errorText: '已回复 3 轮' }).class).not.toBe('conversation_turn_limit');
    expect(classifyProxyFailure({ status: 400, errorText: '对话轮数已达上限' }).class).not.toBe('conversation_turn_limit');
    expect(classifyProxyFailure({ status: 400, errorText: 'conversation length limit exceeded' }).class)
      .not.toBe('conversation_turn_limit');
  });

  it('classifies group-capacity 404 as model_unsupported with channel_model cooldown', () => {
    const decision = classifyProxyFailure({
      status: 404,
      errorText: 'Model "gpt-5.6-luna" is not supported by any configured account in this group',
    });
    expect(decision.class).toBe('model_unsupported');
    expect(decision.cooldownScope).toBe('channel_model');
    expect(decision.retryChannel).toBe(true);
  });

  it('classifies 410 end-of-life as model_unsupported and failover-eligible', () => {
    const decision = classifyProxyFailure({
      status: 410,
      errorText: "The model 'deepseek-ai/deepseek-v4-flash' has reached its end of life on 2026-08-07T09:00:00Z and is no longer available.",
    });
    expect(decision.class).toBe('model_unsupported');
    expect(decision.cooldownScope).toBe('channel_model');
    expect(decision.retryChannel).toBe(true);

    // Bare 410 (e.g. LittleSheep "Gone") is also failover-eligible: the
    // channel is gone but another site may still serve the model.
    const bare410 = classifyProxyFailure({ status: 410, errorText: 'gone' });
    expect(bare410.class).toBe('model_unsupported');
    expect(bare410.retryChannel).toBe(true);
  });

  it('classifies 413 payload-too-large as failover-eligible with channel cooldown', () => {
    // A body-size cap is channel-local configuration; another channel with a
    // higher limit may accept the same body, so fail over instead of
    // terminating the request.
    const decision = classifyProxyFailure({
      status: 413,
      errorText: 'Upstream returned HTTP 413: 413 Request Entity Too Large',
    });
    expect(decision.retryChannel).toBe(true);
    expect(decision.class).toBe('transient_upstream');
    expect(decision.cooldownScope).toBe('channel');
  });

  it('classifies context overflow as a site-switchable signal when context-aware routing is on', () => {
    const previousMode = config.contextAwareRouting;
    try {
      // Default mode (exclude_known): another site may serve a larger window,
      // so overflow fails over to the next candidate instead of terminating
      // the request. Never counted as a site failure either way.
      config.contextAwareRouting = 'exclude_known';
      const decision = classifyProxyFailure({
        status: 400,
        errorText: "This endpoint's maximum context length is 256000 tokens. However, you requested about 256433 tokens.",
      });
      expect(decision.class).toBe('request_validation');
      expect(decision.retryChannel).toBe(true);
      expect(decision.cooldownScope).toBe('none');

      const chinese = classifyProxyFailure({
        status: 400,
        errorText: '上下文长度超出限制',
      });
      expect(chinese.retryChannel).toBe(true);

      // Legacy fail-fast when the feature is off: without per-site capability
      // data every failover would hit the same rejection.
      config.contextAwareRouting = 'off';
      const legacy = classifyProxyFailure({
        status: 400,
        errorText: '上下文长度超出限制',
      });
      expect(legacy.class).toBe('request_validation');
      expect(legacy.retryChannel).toBe(false);
    } finally {
      config.contextAwareRouting = previousMode;
    }
  });

  it('keeps model-scoped no-channel 503 from cascading protocols', () => {
    const modelScoped = classifyProxyFailure({
      status: 503,
      errorText: 'No available channels for this model',
    });
    expect(modelScoped.retryChannel).toBe(true);
    expect(modelScoped.cascadeEndpoint).toBe(false);

    const pathLocal = classifyProxyFailure({
      status: 503,
      errorText: 'no available channel',
    });
    expect(pathLocal.cascadeEndpoint).toBe(true);
  });

  it('resolveSiteRuntimeFailurePenalty ranks transient 5xx highest', () => {
    const transient = resolveSiteRuntimeFailurePenalty({ status: 503, errorText: 'service unavailable' });
    const model = resolveSiteRuntimeFailurePenalty({ status: 400, errorText: 'unsupported model' });
    const validation = resolveSiteRuntimeFailurePenalty({ status: 400, errorText: 'invalid json' });
    expect(transient).toBeGreaterThan(model);
    expect(model).toBeGreaterThan(validation);
  });

  it('isTransientSiteRuntimeFailure excludes hard failures', () => {
    expect(isTransientSiteRuntimeFailure({ status: 502, errorText: 'bad gateway' })).toBe(true);
    expect(isTransientSiteRuntimeFailure({ status: 500, errorText: 'unsupported model' })).toBe(false);
    expect(isTransientSiteRuntimeFailure({ status: 429, errorText: 'quota exceeded' })).toBe(false);
    expect(isTransientSiteRuntimeFailure({ status: 400, errorText: 'validation error' })).toBe(false);
  });

  it('transient patterns include retryable timeout vocabulary', () => {
    expect(matchesAnyPattern(SITE_TRANSIENT_FAILURE_PATTERNS, 'ECONNRESET')).toBe(true);
    expect(matchesAnyPattern(SITE_TRANSIENT_FAILURE_PATTERNS, 'overloaded')).toBe(true);
  });

  it('treats site endpoint-pool exhaustion as transient with high penalty', () => {
    const ctx = { errorText: '当前站点的 API 请求地址均不可用' };
    expect(isTransientSiteRuntimeFailure(ctx)).toBe(true);
    expect(resolveSiteRuntimeFailurePenalty(ctx)).toBeGreaterThanOrEqual(2.5);
  });

  it('classifies Cloudflare WAF 403 as transient with high penalty', () => {
    const ctx = { status: 403, errorText: 'Your request was blocked. Error code: 1010. CF-RAY: abc' };
    expect(isWafBlockedRuntimeFailure(ctx)).toBe(true);
    expect(isTransientSiteRuntimeFailure(ctx)).toBe(true);
    expect(resolveSiteRuntimeFailurePenalty(ctx)).toBe(2.4);
    // Plain auth 403 without WAF vocabulary stays non-transient.
    expect(isTransientSiteRuntimeFailure({ status: 403, errorText: 'invalid api key' })).toBe(false);
  });

  it('isCredentialInvalidFailure detects site-level credential death, not WAF/bare forbidden', () => {
    // Organization disabled → credential_invalid
    expect(isCredentialInvalidFailure({ status: 401, errorText: 'This organization has been disabled.' })).toBe(true);
    expect(isCredentialInvalidFailure({ status: 403, errorText: 'This organization has been restricted.' })).toBe(true);
    // Access terminated / policy violation
    expect(isCredentialInvalidFailure({ status: 403, errorText: 'Your access was terminated due to violation of our policies.' })).toBe(true);
    // Account deactivated / not authorized
    expect(isCredentialInvalidFailure({ status: 403, errorText: 'This account has been deactivated.' })).toBe(true);
    expect(isCredentialInvalidFailure({ status: 403, errorText: 'Your account is not authorized to use this API.' })).toBe(true);
    // Operation not allowed / security token invalid
    expect(isCredentialInvalidFailure({ status: 403, errorText: 'Operation not allowed.' })).toBe(true);
    expect(isCredentialInvalidFailure({ status: 403, errorText: 'The security token included in the request is invalid.' })).toBe(true);
    // 已欠费
    expect(isCredentialInvalidFailure({ status: 403, errorText: '已欠费' })).toBe(true);
    // WAF text → NOT credential_invalid
    expect(isCredentialInvalidFailure({ status: 403, errorText: 'Your request was blocked. CF-RAY: xyz' })).toBe(false);
    // Bare forbidden → NOT credential_invalid (stays protocol_hint)
    expect(isCredentialInvalidFailure({ status: 403, errorText: 'forbidden' })).toBe(false);
    // Key-level auth failure → NOT credential_invalid (stays auth_channel)
    expect(isCredentialInvalidFailure({ status: 401, errorText: 'invalid api key' })).toBe(false);
    // Non-401/403 status → false
    expect(isCredentialInvalidFailure({ status: 500, errorText: 'organization disabled' })).toBe(false);
  });

  it('credential_invalid is not transient, has highest penalty, stops failover', () => {
    const ctx = { status: 403, errorText: 'This organization has been disabled.' };
    expect(isTransientSiteRuntimeFailure(ctx)).toBe(false);
    expect(resolveSiteRuntimeFailurePenalty(ctx)).toBe(3.0);
    const decision = classifyProxyFailure(ctx);
    expect(decision.class).toBe('credential_invalid');
    expect(decision.retryChannel).toBe(false);
    expect(decision.cascadeEndpoint).toBe(false);
    expect(decision.cooldownScope).toBe('credential');
    expect(isLowValueFailoverFailureClass('credential_invalid')).toBe(true);
  });

  it('classifyProxyFailure drives cascade/retry/cooldown consistently', () => {
    const ambiguous = classifyProxyFailure({ status: 400, errorText: 'openai_error' });
    expect(ambiguous.class).toBe('ambiguous_client');
    expect(ambiguous.cascadeEndpoint).toBe(false);
    expect(ambiguous.retryChannel).toBe(true);

    const protocolHint = classifyProxyFailure({
      status: 400,
      errorText: 'Unsupported legacy protocol: please use /v1/responses',
    });
    expect(protocolHint.class).toBe('protocol_hint');
    expect(protocolHint.cascadeEndpoint).toBe(true);

    const timeout = classifyProxyFailure({ status: 408, errorText: 'first byte timeout' });
    expect(timeout.class).toBe('timeout');
    expect(timeout.cascadeEndpoint).toBe(false);
    expect(timeout.retryChannel).toBe(true);

    // The mid-stream idle watchdog reuses the timeout vocabulary so a stalled
    // stream is recorded as a timeout (with channel cooldown) rather than an
    // unclassified transport error.
    const streamIdle = classifyProxyFailure({
      status: 0,
      errorText: 'stream idle timeout (90s)',
    });
    expect(streamIdle.class).toBe('timeout');
    expect(streamIdle.retryChannel).toBe(true);

    expect(isLowValueFailoverFailureClass('waf_blocked')).toBe(false);
    expect(isLowValueFailoverFailureClass('timeout')).toBe(true);
    expect(isLowValueFailoverFailureClass('transient_upstream')).toBe(true);
    expect(isLowValueFailoverFailureClass('protocol_hint')).toBe(false);
  });

  it('routes the thinking pass-back verdict into the same-site endpoint cascade', () => {
    const chatVerdict = {
      status: 400,
      errorText: 'Upstream returned HTTP 400: The `content[].thinking` in the thinking mode must be passed back to the API.',
    };
    const decision = classifyProxyFailure(chatVerdict);
    expect(decision.class).toBe('protocol_hint');
    expect(decision.cascadeEndpoint).toBe(true);
    expect(decision.retryChannel).toBe(true);
    expect(decision.cooldownScope).toBe('endpoint');
    expect(shouldAbortSameSiteEndpointForFailure(chatVerdict)).toBe(false);
    expect(shouldAbortSameSiteEndpointForFailure({ status: 400, errorText: 'invalid request body' })).toBe(true);
  });

  it('shouldExcludeSiteForRequestFailure short-circuits operational site failures', async () => {
    const { shouldExcludeSiteForRequestFailure } = await import('./siteFailureClassification.js');
    expect(shouldExcludeSiteForRequestFailure({ status: 408, errorText: 'first byte timeout' })).toBe(true);
    expect(shouldExcludeSiteForRequestFailure({ status: 503, errorText: 'bad gateway' })).toBe(true);
    expect(shouldExcludeSiteForRequestFailure({ status: 403, errorText: 'forbidden' })).toBe(true);
    expect(shouldExcludeSiteForRequestFailure({ status: 403, errorText: 'access denied' })).toBe(true);
    expect(shouldExcludeSiteForRequestFailure({ status: 400, errorText: 'please use /v1/responses' })).toBe(false);
    expect(shouldExcludeSiteForRequestFailure({ status: 400, errorText: 'invalid json' })).toBe(false);
  });

  it('keeps sibling channels usable when one channel answers with empty content', async () => {
    const { shouldExcludeSiteForRequestFailure } = await import('./siteFailureClassification.js');
    // Empty content is a per-channel defect (the relay answers instantly with
    // nothing). Excluding the whole site would drop healthy siblings on the same
    // site, so the failover this failure needs could never happen.
    expect(shouldExcludeSiteForRequestFailure({
      status: 502,
      errorText: 'Upstream returned empty content',
    })).toBe(false);
    // A real origin 5xx still takes the whole site out.
    expect(shouldExcludeSiteForRequestFailure({
      status: 502,
      errorText: 'bad gateway',
    })).toBe(true);
  });

  it('classifies bare transport failures as retryable and low-value', async () => {
    const { classifyProxyFailure, isLowValueFailoverFailureClass } =
      await import('./siteFailureClassification.js');

    // undici's opaque messages must not fall through to 'unknown': that class is
    // not low-value, so a local outage (every outbound connection failing at
    // once) walked the entire candidate pool before giving up.
    for (const errorText of ['fetch failed', 'terminated', 'socket hang up', 'fetch failed (ECONNRESET)']) {
      const decision = classifyProxyFailure({ status: 0, errorText });
      expect(decision.class).toBe('transient_upstream');
      expect(decision.retryChannel).toBe(true);
      expect(isLowValueFailoverFailureClass(decision.class)).toBe(true);
    }
  });

  it('scopes a host-level transport failure to the whole site', async () => {
    const { classifyProxyFailure } = await import('./siteFailureClassification.js');

    // Refused / unresolvable / TLS-broken: broken for every model on that site.
    for (const errorText of [
      'fetch failed (ECONNREFUSED 10.0.0.7:443)',
      'fetch failed (ENOTFOUND api.example.com)',
      'fetch failed (UNABLE_TO_VERIFY_LEAF_SIGNATURE)',
      'fetch failed (UND_ERR_CONNECT_TIMEOUT)',
    ]) {
      expect(classifyProxyFailure({ status: 0, errorText }).cooldownScope).toBe('site');
    }

    // A mid-flight reset is a channel blip, not a site verdict.
    expect(classifyProxyFailure({ status: 0, errorText: 'fetch failed (ECONNRESET)' }).cooldownScope)
      .toBe('channel');
  });

  it('stops cross-channel retries after two identical request-shape failures', async () => {
    const { noteFailoverFailureAndShouldStop } = await import('./proxyChannelRetry.js');
    const state = { lowValueStreak: 0, lastClass: null as string | null };
    expect(classifyProxyFailure({ status: 400, errorText: 'gpt-6.1-sol requires Responses for tool calls' }).class).toBe('ambiguous_client');
    expect(noteFailoverFailureAndShouldStop(state, 400, 'gpt-6.1-sol requires Responses for tool calls')).toBe(false);
    expect(noteFailoverFailureAndShouldStop(state, 400, 'gpt-6.1-sol requires Responses for tool calls')).toBe(true);
  });

  it('stops the failover cascade after two consecutive transport failures', async () => {
    const { noteFailoverFailureAndShouldStop } = await import('./proxyChannelRetry.js');
    const state = { lowValueStreak: 0, lastClass: null as string | null };

    expect(noteFailoverFailureAndShouldStop(state, 0, 'fetch failed')).toBe(false);
    expect(noteFailoverFailureAndShouldStop(state, 0, 'fetch failed')).toBe(true);
  });
});

describe('timeout penalty and channel affinity', () => {
  it('treats a first-byte timeout as a latency observation, not a 5xx', () => {
    expect(resolveSiteRuntimeFailurePenalty({
      status: 408,
      errorText: 'first byte timeout (8s)',
    })).toBe(0.4);
    // A real gateway failure keeps the hard-5xx weight.
    expect(resolveSiteRuntimeFailurePenalty({
      status: 502,
      errorText: 'bad gateway',
    })).toBe(2.5);
  });

  it('keeps the sticky binding on a timeout while still failing over', () => {
    const timeout = buildProxyFailureDisposition({
      status: 408,
      errorText: 'first byte timeout (8s)',
    });
    expect(timeout.class).toBe('timeout');
    expect(timeout.retryAction).toBe('failover_channel');
    expect(timeout.clearSticky).toBe(false);

    // Other channel-scoped failures still drop the affinity.
    expect(buildProxyFailureDisposition({ status: 502, errorText: 'bad gateway' }).clearSticky).toBe(true);
  });
});

describe('a 5xx body that quotes the request is an origin failure, not a client one', () => {
  it('classifies 500 + "cannot parse" as a retryable upstream failure', () => {
    const failure = classifyProxyFailure({
      status: 500,
      errorText: 'upstream returned malformed response, cannot parse JSON',
    });
    expect(failure.class).toBe('transient_upstream');
    expect(failure.retryChannel).toBe(true);
    expect(failure.cooldownScope).toBe('channel');
  });

  it('still treats the same text at 4xx as request validation', () => {
    const failure = classifyProxyFailure({
      status: 400,
      errorText: 'missing required field: messages',
    });
    expect(failure.class).toBe('request_validation');
    expect(failure.retryChannel).toBe(false);
  });

  it('lets a 5xx count toward the site breaker again', () => {
    expect(isTransientSiteRuntimeFailure({
      status: 500,
      errorText: 'malformed response, cannot parse JSON',
    })).toBe(true);
    expect(resolveSiteRuntimeFailurePenalty({
      status: 500,
      errorText: 'malformed response, cannot parse JSON',
    })).toBeGreaterThan(1);
  });

  it('keeps 4xx validation out of the breaker and lightly penalised', () => {
    expect(isValidationRuntimeFailure({ status: 422, errorText: 'validation failed' })).toBe(true);
    expect(isTransientSiteRuntimeFailure({ status: 422, errorText: 'validation failed' })).toBe(false);
    expect(resolveSiteRuntimeFailurePenalty({ status: 422, errorText: 'validation failed' })).toBe(0.25);
  });
});

describe('transport failures count toward the site breaker', () => {
  it('treats a dead DNS or refused connection as site-transient', () => {
    // Regression: SITE_TRANSIENT_FAILURE_PATTERNS does not contain these spellings, so a
    // host that was broken for every model never advanced the breaker streak.
    for (const text of ['fetch failed', 'getaddrinfo ENOTFOUND upstream.example',
      'connect ECONNREFUSED 10.0.0.1:443', 'tls handshake failure']) {
      expect(isTransientSiteRuntimeFailure({ status: 0, errorText: text })).toBe(true);
    }
  });

  it('penalises an unreachable host harder than a mid-flight reset', () => {
    expect(resolveSiteRuntimeFailurePenalty({ status: 0, errorText: 'fetch failed' })).toBe(2.5);
    expect(resolveSiteRuntimeFailurePenalty({
      status: 0,
      errorText: 'getaddrinfo ENOTFOUND upstream.example',
    })).toBe(3);
  });

  it('leaves a client-side validation error untouched', () => {
    expect(isTransientSiteRuntimeFailure({ status: 422, errorText: 'validation failed' })).toBe(false);
  });
});
