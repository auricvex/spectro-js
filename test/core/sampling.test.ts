import { describe, expect, it } from 'vitest';

import {
  evaluateSampling,
  isSessionSampled,
  isTraceIdSampled,
  matchesSamplingRule,
  traceIdRatioValue,
} from '../../src/core/sampling.js';

describe('core/sampling-rules', () => {
  it('requires all criteria, strict types, and present attributes', () => {
    const context = {
      spanName: 'GET /users',
      attributes: { 'http.route': '/users/[id]', 'http.response.status_code': 200 },
    };
    expect(matchesSamplingRule({ spanName: 'GET /users' }, context)).toBe(true);
    expect(matchesSamplingRule({ spanName: 'GET *' }, context)).toBe(true);
    expect(matchesSamplingRule({ spanName: 'POST *' }, context)).toBe(false);
    expect(matchesSamplingRule({ route: '/users/*' }, context)).toBe(true);
    expect(matchesSamplingRule({ route: '/users/[id]' }, context)).toBe(true);
    expect(matchesSamplingRule({ attributes: { 'http.response.status_code': 200 } }, context)).toBe(
      true,
    );
    // Strict type equality: "200" is not 200.
    expect(
      matchesSamplingRule({ attributes: { 'http.response.status_code': '200' } }, context),
    ).toBe(false);
    // A missing attribute never matches.
    expect(matchesSamplingRule({ attributes: { missing: 'x' } }, context)).toBe(false);
    expect(matchesSamplingRule({ route: '/x' }, { spanName: 's' })).toBe(false);
    // All criteria must match, not any.
    expect(matchesSamplingRule({ spanName: 'GET *', route: '/admin/*' }, context)).toBe(false);
    // An empty rule matches nothing.
    expect(matchesSamplingRule({}, context)).toBe(false);
  });

  it('ratio decisions are deterministic per trace ID and monotonic', () => {
    const traceId = '0123456789abcdef0123456789abcdef';
    expect(traceIdRatioValue(traceId)).toBe(traceIdRatioValue(traceId));
    expect(traceIdRatioValue(traceId)).toBeGreaterThanOrEqual(0);
    expect(traceIdRatioValue(traceId)).toBeLessThan(1);
    expect(isTraceIdSampled(traceId, 1)).toBe(true);
    expect(isTraceIdSampled(traceId, 0)).toBe(false);
    const value = traceIdRatioValue(traceId);
    expect(isTraceIdSampled(traceId, value + 0.01)).toBe(true);
    expect(isTraceIdSampled(traceId, Math.max(0, value - 0.01))).toBe(value - 0.01 > value);
    expect(traceIdRatioValue('not-a-trace-id')).toBe(1);
  });

  it('force-keep beats ratio but never a sampled-out parent', () => {
    const rules = [{ route: '/health' }];
    const root = evaluateSampling({
      spanName: 'GET /health',
      attributes: { 'http.route': '/health' },
      ratio: 0,
      forceKeep: rules,
      traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });
    expect(root).toEqual({ sampled: true, forceKept: true, reason: 'force-keep' });

    const orphan = evaluateSampling({
      spanName: 'GET /health',
      attributes: { 'http.route': '/health' },
      ratio: 0,
      forceKeep: rules,
      parent: { sampled: false, isRemote: true },
    });
    expect(orphan).toEqual({
      sampled: false,
      forceKept: false,
      reason: 'parent-unsampled',
    });

    const child = evaluateSampling({
      spanName: 'GET /health',
      attributes: { 'http.route': '/health' },
      ratio: 0,
      forceKeep: rules,
      parent: { sampled: true },
    });
    // The sampled parent already kept the child; the rule was not
    // the deciding factor, so it does not count as force-kept.
    expect(child).toEqual({ sampled: true, forceKept: false, reason: 'parent-sampled' });
  });

  it('parent decision and always-off take precedence', () => {
    expect(
      evaluateSampling({ spanName: 'child', ratio: 0, parent: { sampled: true } }).sampled,
    ).toBe(true);
    expect(
      evaluateSampling({
        spanName: 'root',
        ratio: 1,
        forceKeep: [{ spanName: 'root' }],
        mode: 'always-off',
      }),
    ).toEqual({ sampled: false, forceKept: false, reason: 'always-off' });
    expect(evaluateSampling({ spanName: 'root', ratio: 0, mode: 'always-on' }).sampled).toBe(true);
    expect(evaluateSampling({ spanName: 'root' }).sampled).toBe(true);
    expect(
      evaluateSampling({
        spanName: 'root',
        ratio: 0,
        traceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      }).sampled,
    ).toBe(false);
  });

  it('session sampling is deterministic and whole-session', () => {
    expect(isSessionSampled('session-example', 1)).toBe(true);
    expect(isSessionSampled('session-example', 0)).toBe(false);
    expect(isSessionSampled('session-example', 0.5)).toBe(isSessionSampled('session-example', 0.5));
  });
});

describe('core/sampling-review-fixes', () => {
  const rules = [{ route: '/health' }];
  const health = { spanName: 'GET /health', attributes: { 'http.route': '/health' } };

  it('missing trace ID fails closed under ratio sampling', () => {
    expect(evaluateSampling({ spanName: 'root', ratio: 0.5 })).toEqual({
      sampled: false,
      forceKept: false,
      reason: 'ratio-out',
    });
    // A matching rule still rescues it, as the deciding factor.
    expect(evaluateSampling({ ...health, ratio: 0.5, forceKeep: rules })).toEqual({
      sampled: true,
      forceKept: true,
      reason: 'force-keep',
    });
    // Ratio 1 keeps everything regardless of trace ID.
    expect(evaluateSampling({ spanName: 'root', ratio: 1 }).sampled).toBe(true);
  });

  it('forceKept counts only when the rule was the deciding factor', () => {
    // Always-on would have kept it anyway.
    expect(evaluateSampling({ ...health, ratio: 1, forceKeep: rules })).toEqual({
      sampled: true,
      forceKept: false,
      reason: 'always-on',
    });
    expect(evaluateSampling({ ...health, ratio: 0, forceKeep: rules, mode: 'always-on' })).toEqual({
      sampled: true,
      forceKept: false,
      reason: 'always-on',
    });
    // Ratio-in would have kept it anyway. This trace ID's ratio value
    // is below 0.99, so the ratio alone keeps the span.
    expect(
      evaluateSampling({
        ...health,
        ratio: 0.99,
        forceKeep: rules,
        traceId: '00000000000000000000000000000001',
      }),
    ).toEqual({ sampled: true, forceKept: false, reason: 'ratio-in' });
    // Ratio-out rescued by the rule counts.
    expect(
      evaluateSampling({
        ...health,
        ratio: 0,
        forceKeep: rules,
        traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      }),
    ).toEqual({ sampled: true, forceKept: true, reason: 'force-keep' });
  });

  it('parentbased-always-off follows a sampled parent, drops the rest', () => {
    expect(
      evaluateSampling({
        ...health,
        forceKeep: rules,
        mode: 'parentbased-always-off',
        parent: { sampled: true },
      }),
    ).toEqual({ sampled: true, forceKept: false, reason: 'parent-sampled' });
    expect(
      evaluateSampling({ ...health, forceKeep: rules, mode: 'parentbased-always-off' }),
    ).toEqual({ sampled: false, forceKept: false, reason: 'always-off' });
    expect(
      evaluateSampling({
        ...health,
        forceKeep: rules,
        mode: 'parentbased-always-off',
        parent: { sampled: false },
      }),
    ).toEqual({ sampled: false, forceKept: false, reason: 'always-off' });
  });

  it('non-parent modes never force-keep over an unsampled remote parent', () => {
    const remoteUnsampled = { sampled: false, isRemote: true };
    expect(
      evaluateSampling({
        ...health,
        ratio: 0,
        forceKeep: rules,
        mode: 'traceidratio',
        parent: remoteUnsampled,
        traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      }),
    ).toEqual({ sampled: false, forceKept: false, reason: 'parent-unsampled' });
    expect(
      evaluateSampling({
        ...health,
        forceKeep: rules,
        mode: 'always-on',
        parent: remoteUnsampled,
      }),
    ).toEqual({ sampled: false, forceKept: false, reason: 'parent-unsampled' });
    // A local unsampled parent is ignored by non-parent modes; the
    // ratio (here rescued by the rule) decides.
    expect(
      evaluateSampling({
        ...health,
        ratio: 0,
        forceKeep: rules,
        mode: 'traceidratio',
        parent: { sampled: false, isRemote: false },
        traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      }),
    ).toEqual({ sampled: true, forceKept: true, reason: 'force-keep' });
  });
});
