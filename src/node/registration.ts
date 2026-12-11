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
 *
 * Ownership, stated plainly:
 * - Providers, context manager, and propagator: spectro registers
 *   only when the global slot is free. On shutdown each disable
 *   closure first checks the global slot still holds spectro's own
 *   registration (identity, where the API exposes a getter) and
 *   removes only that; a replacement registered by the application
 *   after spectro is left untouched.
 * - Diag logger: the OTel API has no diag getter and `setLogger`
 *   always overwrites, so spectro cannot detect an existing or a
 *   replacement diag logger. spectro therefore owns the diag logger
 *   while active (an application diag logger set before init is
 *   overwritten; set it after init to keep it) and deliberately
 *   does NOT disable it on shutdown — disabling could remove an
 *   application logger installed after init. The spectro diag
 *   logger left behind only forwards redacted warn/error lines to
 *   stderr, and a later init overwrites it. (README note for the
 *   coordinator: document this ownership for users.)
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
  const register = (
    name: string,
    accepted: boolean,
    disable: () => void,
    stillOurs: () => boolean = () => true,
  ): void => {
    if (accepted) {
      registered.push(() => {
        // Remove only spectro's own registration: if the
        // application replaced the global after init (disable +
        // register its own), shutdown must not tear theirs down.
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
      process.stderr.write(
        `spectro: opentelemetry ${level}: ${redactText(String(message), options)}\n`,
      );
    } catch {
      // Diagnostics must never crash the app.
    }
  };
  // Diag ownership: see the module comment. Installed with the
  // override message suppressed (a previous spectro logger may
  // still be installed after a shutdown that deliberately did not
  // disable it) and never disabled on shutdown, because a
  // replacement application logger cannot be detected.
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

  const contextManager = new AsyncLocalStorageContextManager();
  contextManager.enable();
  register(
    'context manager',
    context.setGlobalContextManager(contextManager),
    () => {
      context.disable();
    },
    // No public getter; the runtime exposes a private one. Use it
    // when present, and fail safe (do not disable) when it is not.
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
    // getTracerProvider returns a proxy; its delegate is the
    // registered provider.
    () =>
      (trace.getTracerProvider() as unknown as { getDelegate?: () => unknown }).getDelegate?.() ===
      providers.tracerProvider,
  );
  register(
    'meter',
    metrics.setGlobalMeterProvider(providers.meterProvider),
    () => {
      metrics.disable();
    },
    () => metrics.getMeterProvider() === providers.meterProvider,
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

/**
 * One-time SIGTERM/SIGINT handlers (spec 6.8): the callback flushes
 * with a bound and re-raises only when no other listener remains;
 * spectro never calls `process.exit()` and never swallows a signal.
 * Returns a remover for shutdown.
 *
 * Re-raise decision, made at signal receipt after removing
 * spectro's own handler: if any other listener for that signal
 * remains, that listener is (or already was, earlier in the same
 * emit) responsible for the process outcome, and re-raising would
 * invoke it a second time. Only with no listeners left does the
 * callback re-raise, so the process terminates by the signal with
 * the correct status. A `once` application handler registered
 * before spectro has already run and been removed by the time
 * spectro's handler executes, so the count is zero and the
 * re-raise still produces the correct signal exit.
 */
export function registerSignalHandlers(
  onSignal: (signal: NodeJS.Signals, shouldReraise: boolean) => void,
): () => void {
  const handlers: Array<{ signal: NodeJS.Signals; handler: () => void }> = [];
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    const handler = (): void => {
      process.removeListener(signal, handler);
      const shouldReraise = process.listenerCount(signal) === 0;
      onSignal(signal, shouldReraise);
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
