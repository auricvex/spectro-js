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
    expect(child.sampled).toBe(true);
    expect(child.forceKept).toBe(true);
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
