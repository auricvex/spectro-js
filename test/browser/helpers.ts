/**
 * Fake browser environment for unit tests: just enough window,
 * document, navigator, history, and fetch to run the real browser
 * entry in Node. Signals actually received are asserted from the
 * fake export fetch / sendBeacon captures, decoded as OTLP JSON.
 */

export interface ExportRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  keepalive: boolean;
  credentials: string | undefined;
}

export interface BeaconRequest {
  url: string;
  type: string;
  body: string;
}

type Listener = (event: unknown) => void;

class FakeEventTarget {
  #listeners = new Map<string, Set<Listener>>();

  addEventListener(type: string, listener: Listener): void {
    let set = this.#listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.#listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event: Record<string, unknown> = {}): void {
    for (const listener of [...(this.#listeners.get(type) ?? [])]) {
      listener({ type, ...event });
    }
  }

  listenerCount(type: string): number {
    return this.#listeners.get(type)?.size ?? 0;
  }
}

export interface FakeBrowser {
  window: Record<string, unknown> & FakeEventTarget;
  document: Record<string, unknown> & FakeEventTarget;
  exports: ExportRequest[];
  beacons: BeaconRequest[];
  /** Application fetch calls (non-export), with the init seen. */
  appFetches: Array<{ input: unknown; init: RequestInit | undefined }>;
  storage: Map<string, string>;
  setAppFetch: (fn: (input: unknown, init?: RequestInit) => Promise<Response>) => void;
  setExportResponder: (fn: (request: ExportRequest) => Promise<Response> | Response) => void;
  setBeaconResult: (result: boolean) => void;
  navigate: (path: string) => void;
  setPathname: (path: string) => void;
  setMetaTraceparent: (value: string | null) => void;
  restore: () => void;
}

export function installFakeBrowser(
  options: { pathname?: string; framed?: boolean } = {},
): FakeBrowser {
  const exports: ExportRequest[] = [];
  const beacons: BeaconRequest[] = [];
  const appFetches: FakeBrowser['appFetches'] = [];
  let appFetch: (input: unknown, init?: RequestInit) => Promise<Response> = async () =>
    new Response('ok', { status: 200 });
  let exportResponder: (request: ExportRequest) => Promise<Response> | Response = async () =>
    new Response('{}', { status: 200 });
  let beaconResult = true;

  const location = {
    origin: 'https://example.com',
    pathname: options.pathname ?? '/',
    href: `https://example.com${options.pathname ?? '/'}`,
  };
  const syncHref = (): void => {
    location.href = `${location.origin}${location.pathname}`;
  };

  const fakeFetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : (input as Request).url;
    const absolute = new URL(url, location.href).href;
    if (
      absolute.includes('/__spectro/v1/') ||
      absolute.includes('/v1/traces') ||
      absolute.includes('/v1/logs')
    ) {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key] = value;
      });
      const request: ExportRequest = {
        url: absolute,
        method: init?.method ?? 'GET',
        headers,
        body: typeof init?.body === 'string' ? init.body : '',
        keepalive: init?.keepalive === true,
        credentials: init?.credentials,
      };
      exports.push(request);
      return exportResponder(request);
    }
    appFetches.push({ input, init });
    return appFetch(input, init);
  };

  const storage = new Map<string, string>();
  const windowTarget = new FakeEventTarget();
  const documentTarget = new FakeEventTarget();
  let metas: { getAttribute: () => string; remove: () => void }[] = [];

  const history = {
    pushState: (_data: unknown, _unused: string, url?: string | URL | null): void => {
      if (url !== undefined && url !== null) {
        location.pathname = new URL(String(url), location.href).pathname;
        syncHref();
      }
    },
    replaceState: (_data: unknown, _unused: string, url?: string | URL | null): void => {
      if (url !== undefined && url !== null) {
        location.pathname = new URL(String(url), location.href).pathname;
        syncHref();
      }
    },
  };

  const fakeWindow = Object.assign(windowTarget, {
    location,
    history,
    fetch: fakeFetch,
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, value);
      },
    },
    top: undefined as unknown,
    self: undefined as unknown,
  });
  fakeWindow.self = fakeWindow;
  fakeWindow.top = options.framed === true ? {} : fakeWindow;

  const fakeDocument = Object.assign(documentTarget, {
    visibilityState: 'visible',
    querySelector: (_selector: string) => metas[0] ?? null,
    querySelectorAll: (_selector: string) => [...metas],
  });

  const fakeNavigator = {
    userAgent:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    sendBeacon: (url: string, data: Blob): boolean => {
      void data.text().then((body) => {
        beacons.push({ url, type: data.type, body });
      });
      return beaconResult;
    },
  };

  const previous = {
    window: (globalThis as Record<string, unknown>)['window'],
    document: (globalThis as Record<string, unknown>)['document'],
    navigator: (globalThis as Record<string, unknown>)['navigator'],
  };
  Object.defineProperty(globalThis, 'window', { value: fakeWindow, configurable: true });
  Object.defineProperty(globalThis, 'document', { value: fakeDocument, configurable: true });
  Object.defineProperty(globalThis, 'navigator', { value: fakeNavigator, configurable: true });

  return {
    window: fakeWindow as unknown as FakeBrowser['window'],
    document: fakeDocument as unknown as FakeBrowser['document'],
    exports,
    beacons,
    appFetches,
    storage,
    setAppFetch: (fn) => {
      appFetch = fn;
    },
    setExportResponder: (fn) => {
      exportResponder = fn;
    },
    setBeaconResult: (result) => {
      beaconResult = result;
    },
    navigate: (path) => {
      location.pathname = path;
      syncHref();
    },
    setPathname: (path) => {
      location.pathname = path;
      syncHref();
    },
    setMetaTraceparent: (value) => {
      if (value === null) {
        metas = [];
        return;
      }
      const entry = {
        getAttribute: () => value,
        remove: () => {
          metas = metas.filter((candidate) => candidate !== entry);
        },
      };
      metas.push(entry);
    },
    restore: () => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) {
          delete (globalThis as Record<string, unknown>)[key];
        } else {
          Object.defineProperty(globalThis, key, { value, configurable: true });
        }
      }
    },
  };
}

/** Decode every OTLP JSON log record from export + beacon bodies. */
export function capturedLogs(browser: FakeBrowser): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = [];
  for (const body of [
    ...browser.exports.map((entry) => entry.body),
    ...browser.beacons.map((entry) => entry.body),
  ]) {
    if (body.length === 0) {
      continue;
    }
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const resourceLogs = parsed['resourceLogs'] as Array<Record<string, unknown>> | undefined;
    for (const resource of resourceLogs ?? []) {
      const scopeLogs = resource['scopeLogs'] as Array<Record<string, unknown>>;
      for (const scope of scopeLogs) {
        for (const record of scope['logRecords'] as Array<Record<string, unknown>>) {
          records.push(record);
        }
      }
    }
  }
  return records;
}

export function capturedSpans(browser: FakeBrowser): Array<Record<string, unknown>> {
  const spans: Array<Record<string, unknown>> = [];
  for (const body of [
    ...browser.exports.map((entry) => entry.body),
    ...browser.beacons.map((entry) => entry.body),
  ]) {
    if (body.length === 0) {
      continue;
    }
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const resourceSpans = parsed['resourceSpans'] as Array<Record<string, unknown>> | undefined;
    for (const resource of resourceSpans ?? []) {
      const scopeSpans = resource['scopeSpans'] as Array<Record<string, unknown>>;
      for (const scope of scopeSpans) {
        for (const span of scope['spans'] as Array<Record<string, unknown>>) {
          spans.push(span);
        }
      }
    }
  }
  return spans;
}

/** OTLP attribute list -> plain object with decoded scalar values. */
export function attributesOf(record: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const attributes = (record['attributes'] ?? []) as Array<{
    key: string;
    value: Record<string, unknown>;
  }>;
  for (const attribute of attributes) {
    const value = attribute.value;
    result[attribute.key] =
      value['stringValue'] ??
      value['boolValue'] ??
      (value['intValue'] === undefined ? value['doubleValue'] : Number(value['intValue']));
  }
  return result;
}

export function eventsNamed(
  browser: FakeBrowser,
  eventName: string,
): Array<Record<string, unknown>> {
  return capturedLogs(browser).filter((record) => record['eventName'] === eventName);
}

export async function settle(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}
