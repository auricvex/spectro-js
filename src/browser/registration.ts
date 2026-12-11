import { context, DiagLogLevel, diag, logs, propagation, trace } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import type { LoggerProvider } from '@opentelemetry/sdk-logs';
import { StackContextManager, type TracerProvider } from '@opentelemetry/sdk-trace';

import type { WarnFn } from '../core/config.js';
import { type RedactionOptions, redactText } from '../core/redaction.js';

/**
 * Global registration (D39): stack context manager, W3C
 * trace-context propagation only (baggage dropped, never forwarded),
 * tracer and logger providers — each `setGlobal*` boolean checked,
 * because a silently refused registration is silent data loss.
 * Returns disable functions for exactly the globals spectro itself
 * registered; shutdown removes only its own, never a replacement
 * the application installed afterwards.
 *
 * Diag ownership mirrors the Node entry: spectro owns the diag
 * logger while active and deliberately does not disable it on
 * shutdown, because the API has no diag getter and disabling could
 * remove an application logger installed after init.
 */
export function registerBrowserGlobals(
  providers: { tracerProvider: TracerProvider; loggerProvider: LoggerProvider },
  redaction: RedactionOptions,
  warn: WarnFn,
): Array<() => void> {
  const registered: Array<() => void> = [];
  const register = (
    name: string,
    accepted: boolean,
    disable: () => void,
    stillOurs: () => boolean = () => true,
  ): void => {
    if (accepted) {
      registered.push(() => {
        let ours = false;
        try {
          ours = stillOurs();
        } catch {
          ours = false;
        }
        if (ours) {
          disable();
        }
      });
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
      warn(`spectro: opentelemetry ${level}: ${redactText(String(message), options)}`);
    } catch {
      // Diagnostics must never crash the app.
    }
  };
  diag.setLogger(
    {
      error: writeDiag('error'),
      warn: writeDiag('warn'),
      info: () => {},
      debug: () => {},
      verbose: () => {},
    },
    { logLevel: DiagLogLevel.WARN, suppressOverrideMessage: true },
  );
  const contextManager = new StackContextManager();
  contextManager.enable();
  register(
    'context manager',
    context.setGlobalContextManager(contextManager),
    () => {
      context.disable();
    },
    () =>
      (context as unknown as { _getContextManager?: () => unknown })._getContextManager?.() ===
      contextManager,
  );
  const propagator = new W3CTraceContextPropagator();
  register(
    'propagator',
    propagation.setGlobalPropagator(propagator),
    () => {
      propagation.disable();
    },
    () =>
      (
        propagation as unknown as { _getGlobalPropagator?: () => unknown }
      )._getGlobalPropagator?.() === propagator,
  );
  register(
    'tracer',
    trace.setGlobalTracerProvider(providers.tracerProvider),
    () => {
      trace.disable();
    },
    () =>
      (trace.getTracerProvider() as unknown as { getDelegate?: () => unknown }).getDelegate?.() ===
      providers.tracerProvider,
  );
  register(
    'logger',
    logs.setGlobalLoggerProvider(providers.loggerProvider),
    () => {
      logs.disable();
    },
    () => logs.getLoggerProvider() === providers.loggerProvider,
  );
  return registered;
}
