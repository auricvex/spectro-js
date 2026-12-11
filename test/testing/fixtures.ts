/** OTLP/JSON payload fixtures shaped like exporter output. */

export const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
export const SPAN_ID = '00f067aa0ba902b7';

export function tracesPayload(): unknown {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [{ key: 'service.name', value: { stringValue: 'example-service' } }],
        },
        scopeSpans: [
          {
            scope: {
              name: 'example-scope',
              version: '1.2.3',
              attributes: [{ key: 'example.scope', value: { stringValue: 'traces' } }],
            },
            spans: [
              {
                traceId: TRACE_ID,
                spanId: SPAN_ID,
                parentSpanId: 'b9c7c989b97918e1',
                name: 'example.operation',
                traceState: 'example=state1',
                kind: 2,
                startTimeUnixNano: '1700000000000000000',
                endTimeUnixNano: 1700000001000000000,
                attributes: [
                  { key: 'http.response.status_code', value: { intValue: '200' } },
                  { key: 'example.ratio', value: { doubleValue: 0.5 } },
                  { key: 'example.ok', value: { boolValue: true } },
                  { key: 'apiKey', value: { stringValue: '[REDACTED]' } },
                  {
                    key: 'example.tags',
                    value: {
                      arrayValue: {
                        values: [{ stringValue: 'a' }, { intValue: 2 }],
                      },
                    },
                  },
                  {
                    key: 'example.nested',
                    value: {
                      kvlistValue: {
                        values: [{ key: 'inner', value: { stringValue: 'value' } }],
                      },
                    },
                  },
                ],
                events: [
                  {
                    name: 'exception',
                    timeUnixNano: '1700000000500000000',
                    attributes: [
                      {
                        key: 'exception.type',
                        value: { stringValue: 'ExampleError' },
                      },
                    ],
                  },
                ],
                status: { code: 2, message: 'example failure' },
              },
            ],
          },
        ],
      },
    ],
  };
}

export function logsPayload(): unknown {
  return {
    resourceLogs: [
      {
        resource: {
          attributes: [{ key: 'service.name', value: { stringValue: 'example-service' } }],
        },
        scopeLogs: [
          {
            scope: {
              name: 'example-scope',
              attributes: [{ key: 'example.scope', value: { stringValue: 'logs' } }],
            },
            logRecords: [
              {
                timeUnixNano: '1700000000000000000',
                severityNumber: 9,
                severityText: 'INFO',
                body: { stringValue: 'operation complete' },
                attributes: [{ key: 'example.outcome', value: { stringValue: 'ok' } }],
                traceId: TRACE_ID,
                spanId: SPAN_ID,
              },
              {
                severityNumber: 9,
                body: { stringValue: 'navigation' },
                attributes: [{ key: 'event.name', value: { stringValue: 'page.view' } }],
              },
            ],
          },
        ],
      },
    ],
  };
}

export function metricsPayload(): unknown {
  return {
    resourceMetrics: [
      {
        resource: { attributes: [] },
        scopeMetrics: [
          {
            scope: {
              name: 'example-scope',
              attributes: [{ key: 'example.scope', value: { stringValue: 'metrics' } }],
            },
            metrics: [
              {
                name: 'example.requests',
                unit: '{request}',
                sum: {
                  dataPoints: [
                    {
                      attributes: [
                        {
                          key: 'http.request.method',
                          value: { stringValue: 'GET' },
                        },
                      ],
                      startTimeUnixNano: '1700000000000000000',
                      timeUnixNano: '1700000060000000000',
                      asInt: '42',
                    },
                  ],
                },
              },
              {
                name: 'http.server.request.duration',
                unit: 's',
                histogram: {
                  dataPoints: [
                    {
                      attributes: [{ key: 'http.route', value: { stringValue: '/example' } }],
                      count: '3',
                      sum: 1.5,
                      bucketCounts: ['1', '2', '0'],
                      explicitBounds: [0.1, 0.5],
                      min: 0.05,
                      max: 0.9,
                    },
                  ],
                },
              },
              {
                name: 'spectro.node.heap.used',
                unit: 'By',
                gauge: { dataPoints: [{ asDouble: 12345.5 }] },
              },
            ],
          },
        ],
      },
    ],
  };
}
