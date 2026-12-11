import { BROWSER_RESOURCE_ATTRIBUTE_ALLOWLIST } from '../core/attributes.js';
import type { DiagnosticsStore } from '../core/diagnostics.js';
import {
  type CanonicalizeContext,
  canonicalizeAnyValue,
  canonicalizeAttributeList,
  type JsonRecord,
  MAX_STRING_VALUE_LENGTH,
  optionalArray,
  RelaySchemaError,
  redactFreeText,
  requireRecord,
  schemaViolation,
} from './attributes.js';
import {
  canonicalEnum,
  canonicalFlags,
  canonicalId,
  canonicalTimestamp,
  optionalId,
  optionalTimestamp,
  requiredName,
  SEVERITY_NAMES,
  SPAN_KIND_NAMES,
  STATUS_CODE_NAMES,
} from './fields.js';

/**
 * Payload canonicalization (spec section 8.5). The relay never
 * forwards the original body: it parses, schema-validates with hard
 * caps, strips client-asserted identity, redacts, stamps
 * relay-configured identity, and re-encodes canonical JSON.
 * Unknown fields are dropped at every level; wrong types are a 400.
 */

export interface RelayIdentity {
  serviceName: string;
  environment?: string;
  release?: string;
  /** From the auth callback; stamped as a resource attribute. */
  subjectId?: string;
}

/** Scope name/version are replaced with spectro's own (section 8.5). */
export const RELAY_SCOPE_NAME = '@auricvex/spectro';
/** Kept in step with the package version; 0.0.0 until first release. */
export const RELAY_SCOPE_VERSION = '0.0.0';

const MAX_RESOURCE_ENTRIES = 16;
const MAX_SCOPE_ENTRIES = 64;
const MAX_EVENTS_PER_SPAN = 128;
const MAX_LINKS_PER_SPAN = 128;

/** Resource keys stamped from relay config, never trusted from the client. */
const RESOURCE_STAMPED_KEYS: ReadonlySet<string> = new Set([
  'deployment.environment.name',
  'spectro.release',
  'telemetry.sdk.name',
  'telemetry.sdk.version',
  'telemetry.sdk.language',
]);

const RESOURCE_ALLOWLIST: ReadonlySet<string> = new Set(BROWSER_RESOURCE_ATTRIBUTE_ALLOWLIST);

interface PayloadContext extends CanonicalizeContext {
  identity: RelayIdentity;
  maxRecords: number;
  records: number;
}

function countRecord(ctx: PayloadContext): void {
  ctx.records += 1;
  if (ctx.records > ctx.maxRecords) {
    throw new RelaySchemaError('record_cap_exceeded');
  }
}

function canonicalResource(raw: unknown, ctx: PayloadContext): JsonRecord {
  const resource = raw === undefined ? {} : requireRecord(raw);
  const kept = canonicalizeAttributeList(resource['attributes'], ctx, {
    allowlist: RESOURCE_ALLOWLIST,
    stripKeys: RESOURCE_STAMPED_KEYS,
  });
  const stamped: { key: string; value: JsonRecord }[] = [
    { key: 'service.name', value: { stringValue: ctx.identity.serviceName } },
    { key: 'telemetry.sdk.name', value: { stringValue: 'spectro' } },
    { key: 'telemetry.sdk.version', value: { stringValue: RELAY_SCOPE_VERSION } },
    { key: 'telemetry.sdk.language', value: { stringValue: 'webjs' } },
  ];
  if (ctx.identity.release !== undefined) {
    stamped.push(
      { key: 'service.version', value: { stringValue: ctx.identity.release } },
      { key: 'spectro.release', value: { stringValue: ctx.identity.release } },
    );
  }
  if (ctx.identity.environment !== undefined) {
    stamped.push({
      key: 'deployment.environment.name',
      value: { stringValue: ctx.identity.environment },
    });
  }
  if (ctx.identity.subjectId !== undefined) {
    stamped.push({
      key: 'spectro.relay.subject_id',
      value: { stringValue: ctx.identity.subjectId },
    });
  }
  const attributes = [...stamped, ...kept].sort((a, b) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
  );
  return { attributes };
}

function canonicalScope(raw: unknown, ctx: PayloadContext): JsonRecord {
  const scope = raw === undefined ? {} : requireRecord(raw);
  // Scope attributes are dropped, not forwarded: the browser client
  // never sends any, and an arbitrary client-asserted attribute set
  // on the scope is surface with no legitimate use. They are still
  // validated and counted against the per-request budgets.
  const attributes = canonicalizeAttributeList(scope['attributes'], ctx);
  if (attributes.length > 0) {
    ctx.diagnostics.increment('redactionsApplied', attributes.length);
  }
  return { name: RELAY_SCOPE_NAME, version: RELAY_SCOPE_VERSION };
}

function canonicalSpanEvent(raw: unknown, ctx: PayloadContext): JsonRecord {
  const event = requireRecord(raw);
  const result: JsonRecord = {
    timeUnixNano: canonicalTimestamp(event['timeUnixNano']),
    name: requiredName(event['name'], ctx),
  };
  const attributes = canonicalizeAttributeList(event['attributes'], ctx);
  if (attributes.length > 0) {
    result['attributes'] = attributes;
  }
  return result;
}

function canonicalSpanLink(raw: unknown, ctx: PayloadContext): JsonRecord {
  const link = requireRecord(raw);
  const result: JsonRecord = {
    traceId: canonicalId(link['traceId'], 32),
    spanId: canonicalId(link['spanId'], 16),
  };
  // traceState is not forwarded: vendor state is opaque client
  // data the upstream does not need (trace joining uses IDs).
  const attributes = canonicalizeAttributeList(link['attributes'], ctx);
  if (attributes.length > 0) {
    result['attributes'] = attributes;
  }
  const flags = canonicalFlags(link['flags']);
  if (flags !== undefined) {
    result['flags'] = flags;
  }
  return result;
}

function canonicalSpan(raw: unknown, ctx: PayloadContext): JsonRecord {
  countRecord(ctx);
  const span = requireRecord(raw);
  const result: JsonRecord = {
    traceId: canonicalId(span['traceId'], 32),
    spanId: canonicalId(span['spanId'], 16),
  };
  // traceState is not forwarded (see canonicalSpanLink).
  const parentSpanId = optionalId(span['parentSpanId'], 16);
  if (parentSpanId !== undefined) {
    result['parentSpanId'] = parentSpanId;
  }
  const flags = canonicalFlags(span['flags']);
  if (flags !== undefined) {
    result['flags'] = flags;
  }
  result['name'] = requiredName(span['name'], ctx);
  const kind = canonicalEnum(span['kind'], SPAN_KIND_NAMES, 5);
  if (kind !== undefined) {
    result['kind'] = kind;
  }
  result['startTimeUnixNano'] = canonicalTimestamp(span['startTimeUnixNano']);
  result['endTimeUnixNano'] = canonicalTimestamp(span['endTimeUnixNano']);
  const attributes = canonicalizeAttributeList(span['attributes'], ctx);
  if (attributes.length > 0) {
    result['attributes'] = attributes;
  }
  const events = optionalArray(span['events']);
  if (events.length > MAX_EVENTS_PER_SPAN) {
    schemaViolation();
  }
  if (events.length > 0) {
    result['events'] = events.map((event) => canonicalSpanEvent(event, ctx));
  }
  const links = optionalArray(span['links']);
  if (links.length > MAX_LINKS_PER_SPAN) {
    schemaViolation();
  }
  if (links.length > 0) {
    result['links'] = links.map((link) => canonicalSpanLink(link, ctx));
  }
  if (span['status'] !== undefined) {
    const status = requireRecord(span['status']);
    const canonicalStatus: JsonRecord = {};
    const code = canonicalEnum(status['code'], STATUS_CODE_NAMES, 2);
    if (code !== undefined) {
      canonicalStatus['code'] = code;
    }
    if (status['message'] !== undefined) {
      if (typeof status['message'] !== 'string') {
        schemaViolation();
      }
      if (status['message'].length > 0) {
        canonicalStatus['message'] = redactFreeText(status['message'], 4096, ctx);
      }
    }
    result['status'] = canonicalStatus;
  }
  return result;
}

function canonicalLogRecord(raw: unknown, ctx: PayloadContext): JsonRecord {
  countRecord(ctx);
  const record = requireRecord(raw);
  const result: JsonRecord = {};
  const time = optionalTimestamp(record['timeUnixNano']);
  if (time !== undefined) {
    result['timeUnixNano'] = time;
  }
  const observed = optionalTimestamp(record['observedTimeUnixNano']);
  if (observed !== undefined) {
    result['observedTimeUnixNano'] = observed;
  }
  const severity = canonicalEnum(record['severityNumber'], SEVERITY_NAMES, 24);
  if (severity !== undefined) {
    result['severityNumber'] = severity;
  }
  if (record['severityText'] !== undefined) {
    if (typeof record['severityText'] !== 'string') {
      schemaViolation();
    }
    if (record['severityText'].length > 0) {
      result['severityText'] = redactFreeText(record['severityText'], MAX_STRING_VALUE_LENGTH, ctx);
    }
  }
  if (record['body'] !== undefined) {
    result['body'] = canonicalizeAnyValue('', record['body'], ctx);
  }
  const attributes = canonicalizeAttributeList(record['attributes'], ctx);
  if (attributes.length > 0) {
    result['attributes'] = attributes;
  }
  const flags = canonicalFlags(record['flags']);
  if (flags !== undefined) {
    result['flags'] = flags;
  }
  const traceId = optionalId(record['traceId'], 32);
  if (traceId !== undefined) {
    result['traceId'] = traceId;
  }
  const spanId = optionalId(record['spanId'], 16);
  if (spanId !== undefined) {
    result['spanId'] = spanId;
  }
  if (record['eventName'] !== undefined) {
    if (typeof record['eventName'] !== 'string') {
      schemaViolation();
    }
    if (record['eventName'].length > 0) {
      result['eventName'] = redactFreeText(record['eventName'], MAX_STRING_VALUE_LENGTH, ctx);
    }
  }
  return result;
}

export type RelaySignal = 'traces' | 'logs';

export interface CanonicalizeOptions {
  identity: RelayIdentity;
  maxRecords: number;
  diagnostics: DiagnosticsStore;
}

/**
 * Canonicalize one parsed OTLP/JSON payload for `signal`, returning
 * the re-encoded JSON body to forward. Throws `RelaySchemaError`
 * (`schema_violation` / `duplicate_attribute_keys` -> 400,
 * `record_cap_exceeded` -> 413).
 */
export function canonicalizePayload(
  signal: RelaySignal,
  payload: unknown,
  options: CanonicalizeOptions,
): string {
  const ctx: PayloadContext = {
    diagnostics: options.diagnostics,
    identity: options.identity,
    maxRecords: options.maxRecords,
    totalAttributes: 0,
    totalValueNodes: 0,
    records: 0,
  };
  const root = requireRecord(payload);
  const resourceKey = signal === 'traces' ? 'resourceSpans' : 'resourceLogs';
  const scopeKey = signal === 'traces' ? 'scopeSpans' : 'scopeLogs';
  const recordsKey = signal === 'traces' ? 'spans' : 'logRecords';
  if (!Array.isArray(root[resourceKey])) {
    schemaViolation();
  }
  const resourceEntries = root[resourceKey] as unknown[];
  if (resourceEntries.length > MAX_RESOURCE_ENTRIES) {
    schemaViolation();
  }
  const canonicalResources = resourceEntries.map((entry) => {
    const resourceEntry = requireRecord(entry);
    const scopeEntries = optionalArray(resourceEntry[scopeKey]);
    if (scopeEntries.length > MAX_SCOPE_ENTRIES) {
      schemaViolation();
    }
    const canonicalScopes = scopeEntries.map((scopeEntry) => {
      const scopeRecord = requireRecord(scopeEntry);
      const records = optionalArray(scopeRecord[recordsKey]);
      const canonicalRecords = records.map((record) =>
        signal === 'traces' ? canonicalSpan(record, ctx) : canonicalLogRecord(record, ctx),
      );
      return {
        scope: canonicalScope(scopeRecord['scope'], ctx),
        [recordsKey]: canonicalRecords,
      };
    });
    return {
      resource: canonicalResource(resourceEntry['resource'], ctx),
      [scopeKey]: canonicalScopes,
    };
  });
  return JSON.stringify({ [resourceKey]: canonicalResources });
}
