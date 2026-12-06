import {describe, expect, it} from 'vitest';
import {resolveTraceContext, TRACE_ID_HEADER, withTraceIdHeader} from '../src/observability/trace.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe('Trace context resolution and header propagation', () => {
  it('generates a UUID and sets traceId === requestId when no trace headers are present', () => {
    const request = new Request('https://example.com/mcp', {method: 'POST'});
    const trace = resolveTraceContext(request);

    expect(trace.requestId).toMatch(UUID_PATTERN);
    expect(trace.traceId).toBe(trace.requestId);
    expect(trace.cfRay).toBeUndefined();
  });

  it('propagates a valid X-Trace-Id while generating a distinct requestId', () => {
    const request = new Request('https://example.com/mcp', {
      method: 'POST',
      headers: {
        'X-Trace-Id': '  client-trace_01.abc  ',
      },
    });
    const trace = resolveTraceContext(request);

    expect(trace.traceId).toBe('client-trace_01.abc');
    expect(trace.requestId).toMatch(UUID_PATTERN);
    expect(trace.requestId).not.toBe(trace.traceId);
  });

  it('rejects unsafe or invalid X-Trace-Id values and falls back to traceparent or UUID', () => {
    const invalidWithTraceparent = new Request('https://example.com/mcp', {
      method: 'POST',
      headers: {
        'X-Trace-Id': 'invalid trace with spaces',
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      },
    });
    expect(resolveTraceContext(invalidWithTraceparent).traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');

    const tooLong = new Request('https://example.com/mcp', {
      method: 'POST',
      headers: {'X-Trace-Id': 'a'.repeat(129)},
    });
    const tooLongTrace = resolveTraceContext(tooLong);
    expect(tooLongTrace.traceId).toBe(tooLongTrace.requestId);

    const invalidChars = new Request('https://example.com/mcp', {
      method: 'POST',
      headers: {'X-Trace-Id': 'trace/with:invalid$chars'},
    });
    const invalidCharsTrace = resolveTraceContext(invalidChars);
    expect(invalidCharsTrace.traceId).toBe(invalidCharsTrace.requestId);

    // Fetch Headers rejects CR/LF directly; simulate a raw header value containing control characters.
    const controlCharsRequest = {
      headers: {
        get(name: string): string | null {
          return name.toLowerCase() === 'x-trace-id' ? 'bad\r\ntrace' : null;
        },
      },
    } as unknown as Request;
    const controlCharsTrace = resolveTraceContext(controlCharsRequest);
    expect(controlCharsTrace.traceId).toBe(controlCharsTrace.requestId);
  });

  it('extracts lowercased 32-hex trace ID from valid W3C traceparent', () => {
    const request = new Request('https://example.com/mcp', {
      method: 'POST',
      headers: {
        traceparent: '00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01',
      },
    });
    const trace = resolveTraceContext(request);

    expect(trace.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(trace.requestId).toMatch(UUID_PATTERN);
  });

  it('rejects invalid W3C traceparent headers and falls back to generated UUID', () => {
    const cases = [
      'not-a-traceparent',
      'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      '00-00000000000000000000000000000000-00f067aa0ba902b7-01',
      '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01',
    ];

    for (const traceparent of cases) {
      const request = new Request('https://example.com/mcp', {
        method: 'POST',
        headers: {traceparent},
      });
      const trace = resolveTraceContext(request);
      expect(trace.traceId).toBe(trace.requestId);
    }
  });

  it('prioritizes valid X-Trace-Id over traceparent', () => {
    const request = new Request('https://example.com/mcp', {
      method: 'POST',
      headers: {
        'X-Trace-Id': 'custom-trace-id',
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      },
    });

    expect(resolveTraceContext(request).traceId).toBe('custom-trace-id');
  });

  it('captures trimmed cf-ray when present and omits it when absent or blank', () => {
    const withRay = new Request('https://example.com/mcp', {
      method: 'POST',
      headers: {'cf-ray': '  8a1b2c3d4e5f6789-NRT  '},
    });
    expect(resolveTraceContext(withRay).cfRay).toBe('8a1b2c3d4e5f6789-NRT');

    const blankRay = new Request('https://example.com/mcp', {
      method: 'POST',
      headers: {'cf-ray': '   '},
    });
    expect(resolveTraceContext(blankRay).cfRay).toBeUndefined();
  });

  it('attaches X-Trace-Id while preserving status, headers, and streaming body', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"ok":true}\n\n'));
        controller.close();
      },
    });
    const original = new Response(stream, {
      status: 202,
      statusText: 'Accepted',
      headers: {
        'Content-Type': 'text/event-stream',
        'X-Custom': 'value',
      },
    });

    const wrapped = withTraceIdHeader(original, 'trace-stream-1');
    expect(wrapped.status).toBe(202);
    expect(wrapped.statusText).toBe('Accepted');
    expect(wrapped.headers.get(TRACE_ID_HEADER)).toBe('trace-stream-1');
    expect(wrapped.headers.get('Content-Type')).toBe('text/event-stream');
    expect(wrapped.headers.get('X-Custom')).toBe('value');
    await expect(wrapped.text()).resolves.toBe('data: {"ok":true}\n\n');
  });
});
