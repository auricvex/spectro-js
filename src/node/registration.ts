import { context, DiagLogLevel, diag, logs, metrics, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import type { LoggerProvider } from '@opentelemetry/sdk-logs';
import type { MeterProvider } from '@opentelemetry/sdk-metrics';
import type { TracerProvider } from '@opentelemetry/sdk-trace';

import type { WarnFn } from '../core/config.js';
import { type RedactionOptions, redactText } from '../core/redaction.js';

/**
 * Global registration (D39): async-hooks context, W3C trace-context
 * propagation only (baggage dropped, never forwarded), and the
 * three providers — each `setGlobal*` boolean checked, because a
 * silently refused registration is silent data loss for global
 * telemetry. Returns disable functions for exactly the globals
 * spectro itself registered, so shutdown never tears down a
 * pre-existing provider and a fresh init after reset can register
 * again.
 */
export function registerGlobals(
  providers: {
    tracerProvider: TracerProvider;
    meterProvider: MeterProvider;
    loggerProvider: LoggerProvider;
  },
  redaction: RedactionOptions,
  warn: WarnFn,
): Array<() => void> {
  const registered: Array<() => void> = [];
  const register = (name: string, accepted: boolean, disable: () => void): void => {
    if (accepted) {
      registered.push(disable);
    } else {
      warn(
        `spectro: an OpenTelemetry ${name} was already registered globally; ` +
          `spectro's own API still works, but global ${name} telemetry will not flow through spectro`,
      );
    }
  };

  const writeDiag = (level: string) => (message: string) => {
    try {
      const { diagnostics: _diagnostics, ...options } = redaction;
      process.stderr.write(
        `spectro: opentelemetry ${level}: ${redactText(String(message), options)}\n`,
      );
    } catch {
      // Diagnostics must never crash the app.
    }
  };
  const diagInstalled = diag.setLogger(
    {
      error: writeDiag('error'),
      warn: writeDiag('warn'),
      info: () => {},
      debug: () => {},
      verbose: () => {},
    },
    DiagLogLevel.WARN,
  );
  if (diagInstalled) {
    registered.push(() => {
      diag.disable();
    });
  }

  const contextManager = new AsyncLocalStorageContextManager();
  contextManager.enable();
  register('context manager', context.setGlobalContextManager(contextManager), () => {
    context.disable();
  });
  register('propagator', propagation.setGlobalPropagator(new W3CTraceContextPropagator()), () => {
    propagation.disable();
  });
  register('tracer', trace.setGlobalTracerProvider(providers.tracerProvider), () => {
    trace.disable();
  });
  register('meter', metrics.setGlobalMeterProvider(providers.meterProvider), () => {
    metrics.disable();
  });
  register('logger', logs.setGlobalLoggerProvider(providers.loggerProvider), () => {
    logs.disable();
  });
  return registered;
}

/**
 * One-time SIGTERM/SIGINT handlers (spec 6.8): the callback flushes
 * with a bound and re-raises; spectro never calls `process.exit()`
 * and never swallows a signal. Returns a remover for shutdown.
 */
export function registerSignalHandlers(onSignal: (signal: NodeJS.Signals) => void): () => void {
  const handlers: Array<{ signal: NodeJS.Signals; handler: () => void }> = [];
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    const handler = (): void => {
      onSignal(signal);
    };
    process.once(signal, handler);
    handlers.push({ signal, handler });
  }
  return () => {
    for (const { signal, handler } of handlers) {
      process.removeListener(signal, handler);
    }
    handlers.length = 0;
  };
}
