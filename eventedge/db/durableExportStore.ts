import zlib from 'node:zlib';
import type { EventEdgeLedgerExportPayload } from './export';

export const MAX_DURABLE_EXPORT_BYTES = 50 * 1024 * 1024; // 50 MB (matches POST /api/eventedge/ledger/import)
const MAX_REDIRECT_HOPS = 3;
const FIRESTORE_INLINE_MAX_CHARS = 600_000; // safely below Firestore 1 MiB document limit
const FIRESTORE_CHUNK_SIZE_CHARS = 600_000;
const FIRESTORE_MANIFEST_FORMAT = 'eventedge_durable_export_v2' as const;

export type DurableExportTarget =
  | {
      readonly kind: 'firestore';
      readonly rawUrl: string;
      readonly collection: string;
      readonly documentId: string;
    }
  | {
      readonly kind: 'gcs';
      readonly rawUrl: string;
      readonly bucket: string;
      readonly objectPath: string;
    }
  | {
      readonly kind: 'https';
      readonly rawUrl: string;
      readonly url: URL;
    };

export interface DurableExportLogger {
  readonly info: (message: string) => void;
  readonly warn: (message: string) => void;
  readonly critical?: (message: string) => void;
}

export interface FirestoreDurableStoreAdapter {
  readonly getDoc: (
    collection: string,
    documentId: string
  ) => Promise<Record<string, unknown> | null>;
  readonly setDoc: (
    collection: string,
    documentId: string,
    data: Record<string, unknown>
  ) => Promise<void>;
  readonly getChunk: (
    collection: string,
    documentId: string,
    chunkId: string
  ) => Promise<Record<string, unknown> | null>;
  readonly setChunk: (
    collection: string,
    documentId: string,
    chunkId: string,
    data: Record<string, unknown>
  ) => Promise<void>;
}

export interface GcsDurableStoreAdapter {
  readonly readObject: (bucket: string, objectPath: string) => Promise<Buffer>;
  readonly writeObject: (
    bucket: string,
    objectPath: string,
    body: Buffer,
    contentType: string
  ) => Promise<void>;
}

export interface PersistEventEdgeDurableExportOptions {
  readonly env?: Record<string, string | undefined>;
  readonly durableExportUrl?: string;
  readonly fetchFn?: typeof fetch;
  readonly firestoreAdapter?: FirestoreDurableStoreAdapter;
  readonly gcsAdapter?: GcsDurableStoreAdapter;
  readonly timeoutMs?: number;
  readonly logger?: DurableExportLogger;
}

export interface FetchEventEdgeDurableExportOptions {
  readonly env?: Record<string, string | undefined>;
  readonly fetchFn?: typeof fetch;
  readonly firestoreAdapter?: FirestoreDurableStoreAdapter;
  readonly gcsAdapter?: GcsDurableStoreAdapter;
  readonly timeoutMs?: number;
}

export type PersistEventEdgeDurableExportResult =
  | { readonly status: 'SKIPPED_UNSET' }
  | {
      readonly status: 'PERSISTED';
      readonly target: string;
      readonly kind: 'firestore' | 'gcs' | 'https';
      readonly checksum_sha256: string;
      readonly schema_version: number;
      readonly counts: EventEdgeLedgerExportPayload['counts'];
      readonly chunkCount?: number;
    }
  | {
      readonly status: 'FAILED';
      readonly target: string;
      readonly kind: 'firestore' | 'gcs' | 'https' | 'invalid';
      readonly reason: string;
    };

const DEFAULT_LOGGER: Required<DurableExportLogger> = {
  info: (msg: string) => console.log(msg),
  warn: (msg: string) => console.warn(msg),
  critical: (msg: string) => console.error(msg),
};

export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower === 'metadata.google.internal' ||
    lower.endsWith('.internal') ||
    lower === '0.0.0.0' ||
    lower === '::1' ||
    lower === '::' ||
    lower.startsWith('::ffff:') ||
    lower.startsWith('fc') ||
    lower.startsWith('fd') ||
    lower.startsWith('fe80:')
  ) {
    return true;
  }

  const ipv4Match = lower.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1).map((part) => Number(part));
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
      return true;
    }
    const [a, b] = octets;
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 10) return true; // 10.0.0.0/8 private
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  }

  return false;
}

export function validateDurableExportUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid EVENTEDGE_DURABLE_EXPORT_URL: "${rawUrl}" is not a valid URL.`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(
      `Invalid EVENTEDGE_DURABLE_EXPORT_URL: protocol must be https: (received "${parsed.protocol}").`
    );
  }
  if (isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error(
      `Blocked EVENTEDGE_DURABLE_EXPORT_URL host "${parsed.hostname}": loopback, private, and link-local addresses are forbidden.`
    );
  }
  return parsed;
}

const FIRESTORE_SEGMENT_RE = /^[A-Za-z0-9_.-]{1,128}$/;

export function parseDurableExportTarget(rawUrl: string): DurableExportTarget {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw new Error('EVENTEDGE_DURABLE_EXPORT_URL must not be empty.');
  }

  if (trimmed.startsWith('firestore://')) {
    const remainder = trimmed.slice('firestore://'.length).replace(/^\/+|\/+$/g, '');
    const segments = remainder.split('/');
    if (segments.length !== 2) {
      throw new Error(
        `Invalid Firestore EVENTEDGE_DURABLE_EXPORT_URL "${trimmed}": expected format "firestore://<collection>/<documentId>".`
      );
    }
    const [collection, documentId] = segments;
    if (!FIRESTORE_SEGMENT_RE.test(collection) || !FIRESTORE_SEGMENT_RE.test(documentId)) {
      throw new Error(
        `Invalid Firestore path segments in EVENTEDGE_DURABLE_EXPORT_URL "${trimmed}".`
      );
    }
    if (collection === '.' || collection === '..' || documentId === '.' || documentId === '..') {
      throw new Error(
        `Disallowed relative path segment in EVENTEDGE_DURABLE_EXPORT_URL "${trimmed}".`
      );
    }
    return {
      kind: 'firestore',
      rawUrl: `firestore://${collection}/${documentId}`,
      collection,
      documentId,
    };
  }

  if (trimmed.startsWith('gs://')) {
    const remainder = trimmed.slice('gs://'.length);
    const slashIdx = remainder.indexOf('/');
    if (slashIdx <= 0 || slashIdx === remainder.length - 1) {
      throw new Error(
        `Invalid Cloud Storage EVENTEDGE_DURABLE_EXPORT_URL "${trimmed}": expected format "gs://<bucket>/<objectPath>".`
      );
    }
    const bucket = remainder.slice(0, slashIdx).trim();
    const objectPath = remainder.slice(slashIdx + 1).replace(/^\/+/, '').trim();
    if (!/^[a-z0-9._-]{3,222}$/.test(bucket) || objectPath.length === 0 || objectPath.includes('..')) {
      throw new Error(
        `Invalid Cloud Storage bucket or object path in EVENTEDGE_DURABLE_EXPORT_URL "${trimmed}".`
      );
    }
    return {
      kind: 'gcs',
      rawUrl: `gs://${bucket}/${objectPath}`,
      bucket,
      objectPath,
    };
  }

  const parsedHttps = validateDurableExportUrl(trimmed);
  return {
    kind: 'https',
    rawUrl: parsedHttps.toString(),
    url: parsedHttps,
  };
}

async function createDefaultFirestoreAdapter(): Promise<FirestoreDurableStoreAdapter> {
  const { getAdminFirestore } = await import('../../src/server/phase1Security.ts');
  const db = getAdminFirestore();
  return {
    getDoc: async (collection, documentId) => {
      const snap = await db.collection(collection).doc(documentId).get();
      if (!snap.exists) return null;
      return (snap.data() as Record<string, unknown> | undefined) ?? null;
    },
    setDoc: async (collection, documentId, data) => {
      await db.collection(collection).doc(documentId).set(data);
    },
    getChunk: async (collection, documentId, chunkId) => {
      const snap = await db
        .collection(collection)
        .doc(documentId)
        .collection('chunks')
        .doc(chunkId)
        .get();
      if (!snap.exists) return null;
      return (snap.data() as Record<string, unknown> | undefined) ?? null;
    },
    setChunk: async (collection, documentId, chunkId, data) => {
      await db
        .collection(collection)
        .doc(documentId)
        .collection('chunks')
        .doc(chunkId)
        .set(data);
    },
  };
}

async function createDefaultGcsAdapter(): Promise<GcsDurableStoreAdapter> {
  const [{ getStorage }, { getFirebaseAdminApp }] = await Promise.all([
    import('firebase-admin/storage'),
    import('../../src/server/phase1Security.ts'),
  ]);
  const storage = getStorage(getFirebaseAdminApp());
  return {
    readObject: async (bucket, objectPath) => {
      const [buf] = await storage.bucket(bucket).file(objectPath).download();
      return buf;
    },
    writeObject: async (bucket, objectPath, body, contentType) => {
      await storage.bucket(bucket).file(objectPath).save(body, {
        contentType,
        resumable: false,
        metadata: {
          cacheControl: 'no-store',
        },
      });
    },
  };
}

async function fetchValidatedHttpsUrl(
  initialUrl: URL,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  bearerToken?: string
): Promise<Response> {
  let currentUrl = initialUrl;
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (bearerToken && bearerToken.trim().length > 0) {
    headers.Authorization = `Bearer ${bearerToken.trim()}`;
  }

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const response = await fetchImpl(currentUrl.toString(), {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal,
    });

    if (
      response.status === 301 ||
      response.status === 302 ||
      response.status === 303 ||
      response.status === 307 ||
      response.status === 308
    ) {
      const location = response.headers.get('location');
      if (!location) {
        return response;
      }
      if (hop === MAX_REDIRECT_HOPS) {
        throw new Error(
          `Exceeded maximum redirect hops (${MAX_REDIRECT_HOPS}) fetching durable export.`
        );
      }
      const nextUrl = new URL(location, currentUrl);
      currentUrl = validateDurableExportUrl(nextUrl.toString());
      continue;
    }

    return response;
  }

  throw new Error('Failed to resolve durable export URL.');
}

function decodeGzipBase64Json(base64Payload: string): unknown {
  const compressed = Buffer.from(base64Payload, 'base64');
  const decompressed = zlib.gunzipSync(compressed, {
    maxOutputLength: MAX_DURABLE_EXPORT_BYTES,
  });
  if (decompressed.byteLength > MAX_DURABLE_EXPORT_BYTES) {
    throw new Error(
      `Decompressed durable export (${decompressed.byteLength} bytes) exceeds maximum allowed (${MAX_DURABLE_EXPORT_BYTES} bytes).`
    );
  }
  return JSON.parse(decompressed.toString('utf8'));
}

/**
 * Fetches and parses the EventEdge durable export JSON from `EVENTEDGE_DURABLE_EXPORT_URL`.
 * Supports `firestore://<collection>/<docId>`, `gs://<bucket>/<objectPath>`, and `https://...`.
 */
export async function fetchEventEdgeDurableExport(
  rawUrl: string,
  options: FetchEventEdgeDurableExportOptions = {}
): Promise<{ readonly resolvedUrl: string; readonly payload: unknown }> {
  const env = options.env ?? process.env;
  const target = parseDurableExportTarget(rawUrl);

  if (target.kind === 'firestore') {
    const adapter = options.firestoreAdapter ?? (await createDefaultFirestoreAdapter());
    const manifest = await adapter.getDoc(target.collection, target.documentId);
    if (!manifest) {
      throw new Error(`Durable export Firestore document "${target.rawUrl}" does not exist.`);
    }

    if (typeof manifest.inline_payload_gzip_b64 === 'string') {
      return {
        resolvedUrl: target.rawUrl,
        payload: decodeGzipBase64Json(manifest.inline_payload_gzip_b64),
      };
    }

    if (
      manifest.encoding === 'gzip+base64' &&
      typeof manifest.chunk_count === 'number' &&
      Number.isInteger(manifest.chunk_count) &&
      manifest.chunk_count > 0
    ) {
      const generation =
        typeof manifest.generation === 'string' && manifest.generation.trim().length > 0
          ? manifest.generation.trim()
          : '';
      if (!generation) {
        throw new Error(
          `Durable export Firestore manifest at "${target.rawUrl}" is missing generation key.`
        );
      }
      const parts: string[] = [];
      for (let i = 0; i < manifest.chunk_count; i += 1) {
        const chunkId = `${generation}_${i}`;
        const chunkDoc = await adapter.getChunk(target.collection, target.documentId, chunkId);
        if (!chunkDoc || typeof chunkDoc.data !== 'string') {
          throw new Error(
            `Durable export Firestore chunk "${chunkId}" missing for "${target.rawUrl}".`
          );
        }
        parts.push(chunkDoc.data);
      }
      return {
        resolvedUrl: target.rawUrl,
        payload: decodeGzipBase64Json(parts.join('')),
      };
    }

    // Fallback: direct JSON snapshot document stored without compression envelope
    return {
      resolvedUrl: target.rawUrl,
      payload: manifest,
    };
  }

  if (target.kind === 'gcs') {
    const adapter = options.gcsAdapter ?? (await createDefaultGcsAdapter());
    const buf = await adapter.readObject(target.bucket, target.objectPath);
    if (buf.byteLength > MAX_DURABLE_EXPORT_BYTES) {
      throw new Error(
        `Cloud Storage durable export (${buf.byteLength} bytes) exceeds maximum allowed (${MAX_DURABLE_EXPORT_BYTES} bytes).`
      );
    }
    const payload = JSON.parse(buf.toString('utf8'));
    return {
      resolvedUrl: target.rawUrl,
      payload,
    };
  }

  // HTTPS target
  const fetchImpl = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetchValidatedHttpsUrl(
      target.url,
      fetchImpl,
      controller.signal,
      env.EVENTEDGE_DURABLE_EXPORT_WRITE_TOKEN
    );
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const reason = `HTTP ${response.status} ${response.statusText || ''}`.trim();
    throw new Error(`Failed to fetch durable export from ${target.rawUrl}: ${reason}`);
  }

  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_DURABLE_EXPORT_BYTES) {
      throw new Error(
        `Response size (${declaredBytes} bytes) exceeds maximum allowed (${MAX_DURABLE_EXPORT_BYTES} bytes)`
      );
    }
  }

  const rawText = await response.text();
  if (Buffer.byteLength(rawText, 'utf8') > MAX_DURABLE_EXPORT_BYTES) {
    throw new Error(`Response body exceeds maximum allowed (${MAX_DURABLE_EXPORT_BYTES} bytes)`);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawText);
  } catch (parseErr) {
    throw new Error(
      `Invalid JSON response: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`
    );
  }

  return {
    resolvedUrl: target.rawUrl,
    payload,
  };
}

/**
 * Persists a freshly exported EventEdge ledger snapshot JSON to the durable location
 * configured by `EVENTEDGE_DURABLE_EXPORT_URL` (`firestore://...`, `gs://...`, or writable `https://...`).
 *
 * Designed to be called after `runPaperCycle` succeeds and after `registerExperiment` succeeds so
 * startup restore always fetches the latest state rather than a stale static commit.
 * Never throws: logs clearly on success or failure so completed cycle/registration responses remain intact.
 */
export async function persistEventEdgeDurableExport(
  snapshot: EventEdgeLedgerExportPayload,
  options: PersistEventEdgeDurableExportOptions = {}
): Promise<PersistEventEdgeDurableExportResult> {
  const env = options.env ?? process.env;
  const logger = options.logger ?? DEFAULT_LOGGER;
  const rawUrl = (options.durableExportUrl ?? env.EVENTEDGE_DURABLE_EXPORT_URL ?? '').trim();

  if (rawUrl.length === 0) {
    return { status: 'SKIPPED_UNSET' };
  }

  let target: DurableExportTarget;
  try {
    target = parseDurableExportTarget(rawUrl);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logger.warn(
      `[EventEdge Durable Export WARNING] Invalid EVENTEDGE_DURABLE_EXPORT_URL: ${reason}`
    );
    return { status: 'FAILED', target: rawUrl, kind: 'invalid', reason };
  }

  try {
    const jsonText = JSON.stringify(snapshot);
    const rawBytes = Buffer.byteLength(jsonText, 'utf8');
    if (rawBytes > MAX_DURABLE_EXPORT_BYTES) {
      const reason = `Snapshot size (${rawBytes} bytes) exceeds maximum allowed (${MAX_DURABLE_EXPORT_BYTES} bytes).`;
      logger.warn(`[EventEdge Durable Export WARNING] Refused persist to ${target.rawUrl}: ${reason}`);
      return { status: 'FAILED', target: target.rawUrl, kind: target.kind, reason };
    }

    if (target.kind === 'firestore') {
      const adapter = options.firestoreAdapter ?? (await createDefaultFirestoreAdapter());
      const compressed = zlib.gzipSync(Buffer.from(jsonText, 'utf8'), { level: 6 });
      const b64 = compressed.toString('base64');
      const nowIso = new Date().toISOString();

      if (b64.length <= FIRESTORE_INLINE_MAX_CHARS) {
        await adapter.setDoc(target.collection, target.documentId, {
          format: FIRESTORE_MANIFEST_FORMAT,
          schema_version: snapshot.schema_version,
          exported_at: snapshot.exported_at,
          checksum_sha256: snapshot.checksum_sha256,
          counts: snapshot.counts,
          encoding: 'gzip+base64',
          chunk_count: 0,
          generation: snapshot.checksum_sha256,
          inline_payload_gzip_b64: b64,
          raw_bytes: rawBytes,
          compressed_bytes: compressed.byteLength,
          updated_at: nowIso,
        });
        logger.info(
          `[EventEdge Durable Export] Persisted snapshot to ${target.rawUrl} (inline gzip+base64, schema_version=${snapshot.schema_version}, experiments=${snapshot.counts.experiments}, forecasts=${snapshot.counts.forecasts}, settlements=${snapshot.counts.settlements})`
        );
        return {
          status: 'PERSISTED',
          target: target.rawUrl,
          kind: 'firestore',
          checksum_sha256: snapshot.checksum_sha256,
          schema_version: snapshot.schema_version,
          counts: snapshot.counts,
          chunkCount: 0,
        };
      }

      const chunks: string[] = [];
      for (let offset = 0; offset < b64.length; offset += FIRESTORE_CHUNK_SIZE_CHARS) {
        chunks.push(b64.slice(offset, offset + FIRESTORE_CHUNK_SIZE_CHARS));
      }

      // Write all chunks keyed by checksum generation first, then atomically commit manifest.
      const generation = snapshot.checksum_sha256;
      for (let i = 0; i < chunks.length; i += 1) {
        await adapter.setChunk(target.collection, target.documentId, `${generation}_${i}`, {
          generation,
          chunk_index: i,
          chunk_count: chunks.length,
          data: chunks[i],
          updated_at: nowIso,
        });
      }

      await adapter.setDoc(target.collection, target.documentId, {
        format: FIRESTORE_MANIFEST_FORMAT,
        schema_version: snapshot.schema_version,
        exported_at: snapshot.exported_at,
        checksum_sha256: snapshot.checksum_sha256,
        counts: snapshot.counts,
        encoding: 'gzip+base64',
        chunk_count: chunks.length,
        generation,
        raw_bytes: rawBytes,
        compressed_bytes: compressed.byteLength,
        updated_at: nowIso,
      });

      logger.info(
        `[EventEdge Durable Export] Persisted chunked snapshot to ${target.rawUrl} (${chunks.length} chunks, schema_version=${snapshot.schema_version}, experiments=${snapshot.counts.experiments}, forecasts=${snapshot.counts.forecasts}, settlements=${snapshot.counts.settlements})`
      );
      return {
        status: 'PERSISTED',
        target: target.rawUrl,
        kind: 'firestore',
        checksum_sha256: snapshot.checksum_sha256,
        schema_version: snapshot.schema_version,
        counts: snapshot.counts,
        chunkCount: chunks.length,
      };
    }

    if (target.kind === 'gcs') {
      const adapter = options.gcsAdapter ?? (await createDefaultGcsAdapter());
      await adapter.writeObject(
        target.bucket,
        target.objectPath,
        Buffer.from(jsonText, 'utf8'),
        'application/json'
      );
      logger.info(
        `[EventEdge Durable Export] Persisted snapshot to ${target.rawUrl} (schema_version=${snapshot.schema_version}, experiments=${snapshot.counts.experiments}, forecasts=${snapshot.counts.forecasts}, settlements=${snapshot.counts.settlements})`
      );
      return {
        status: 'PERSISTED',
        target: target.rawUrl,
        kind: 'gcs',
        checksum_sha256: snapshot.checksum_sha256,
        schema_version: snapshot.schema_version,
        counts: snapshot.counts,
      };
    }

    // HTTPS target
    if (target.url.hostname.toLowerCase() === 'raw.githubusercontent.com') {
      const reason =
        'raw.githubusercontent.com is read-only and cannot be auto-updated via HTTP PUT. Point EVENTEDGE_DURABLE_EXPORT_URL to firestore://eventedge_durable_exports/latest or a writable gs:// / https:// object URL.';
      logger.warn(`[EventEdge Durable Export WARNING] ${reason}`);
      return {
        status: 'FAILED',
        target: target.rawUrl,
        kind: 'https',
        reason,
      };
    }

    const fetchImpl = options.fetchFn ?? fetch;
    const timeoutMs = options.timeoutMs ?? 15_000;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    const writeToken = env.EVENTEDGE_DURABLE_EXPORT_WRITE_TOKEN?.trim();
    if (writeToken) {
      headers.Authorization = `Bearer ${writeToken}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(target.url.toString(), {
        method: 'PUT',
        headers,
        body: jsonText,
        redirect: 'manual',
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const reason = `HTTP ${response.status} ${response.statusText || ''}`.trim();
      logger.warn(
        `[EventEdge Durable Export WARNING] Failed to persist durable export to ${target.rawUrl}: ${reason}`
      );
      return {
        status: 'FAILED',
        target: target.rawUrl,
        kind: 'https',
        reason,
      };
    }

    logger.info(
      `[EventEdge Durable Export] Persisted snapshot to ${target.rawUrl} (schema_version=${snapshot.schema_version}, experiments=${snapshot.counts.experiments}, forecasts=${snapshot.counts.forecasts}, settlements=${snapshot.counts.settlements})`
    );
    return {
      status: 'PERSISTED',
      target: target.rawUrl,
      kind: 'https',
      checksum_sha256: snapshot.checksum_sha256,
      schema_version: snapshot.schema_version,
      counts: snapshot.counts,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    logger.warn(
      `[EventEdge Durable Export WARNING] Failed to persist durable export to ${target.rawUrl}: ${reason}`
    );
    return {
      status: 'FAILED',
      target: target.rawUrl,
      kind: target.kind,
      reason,
    };
  }
}
