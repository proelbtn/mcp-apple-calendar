/**
 * HTTP header used to accept and return correlation trace IDs.
 */
export const TRACE_ID_HEADER = 'X-Trace-Id';

/**
 * Per-request correlation identifiers attached to logs and MCP responses.
 */
export interface TraceContext {
  readonly traceId: string;
  readonly requestId: string;
  readonly cfRay?: string;
}

const SAFE_TRACE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/i;
const ALL_ZERO_TRACE_ID = '00000000000000000000000000000000';
const ALL_ZERO_PARENT_ID = '0000000000000000';

function extractValidTraceId(rawValue: string | null): string | undefined {
  if (rawValue === null) {
    return undefined;
  }
  const trimmed = rawValue.trim();
  return SAFE_TRACE_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

function extractTraceIdFromTraceparent(rawValue: string | null): string | undefined {
  if (rawValue === null) {
    return undefined;
  }
  const match = TRACEPARENT_PATTERN.exec(rawValue.trim());
  if (match === null) {
    return undefined;
  }
  const version = match[1].toLowerCase();
  const traceId = match[2].toLowerCase();
  const parentId = match[3].toLowerCase();

  if (version === 'ff' || traceId === ALL_ZERO_TRACE_ID || parentId === ALL_ZERO_PARENT_ID) {
    return undefined;
  }
  return traceId;
}

/**
 * Resolves a TraceContext from incoming request headers or generates a fresh UUID.
 * Priority: valid X-Trace-Id > valid W3C traceparent > generated requestId.
 */
export function resolveTraceContext(request: Request): TraceContext {
  const requestId = crypto.randomUUID();
  const traceId =
    extractValidTraceId(request.headers.get('x-trace-id')) ??
    extractTraceIdFromTraceparent(request.headers.get('traceparent')) ??
    requestId;

  const rawCfRay = request.headers.get('cf-ray')?.trim();
  return {
    traceId,
    requestId,
    ...(rawCfRay !== undefined && rawCfRay !== '' ? {cfRay: rawCfRay} : {}),
  };
}

/**
 * Clones a Response with the X-Trace-Id header set while preserving status and streaming body.
 */
export function withTraceIdHeader(response: Response, traceId: string): Response {
  const headers = new Headers(response.headers);
  headers.set(TRACE_ID_HEADER, traceId);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
