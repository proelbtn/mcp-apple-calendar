import {afterEach, describe, expect, it, vi} from 'vitest';
import {verifyCloudflareAccessRequest} from '../src/auth/access.js';
import {handleFetch} from '../src/index.js';
import {TRACE_ID_HEADER} from '../src/observability/trace.js';
import type {Env} from '../src/types.js';

const mockCtx = {} as ExecutionContext;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function captureAuditLogs(): Array<Record<string, unknown>> {
  const entries: Array<Record<string, unknown>> = [];
  const collect = (message?: unknown) => {
    if (typeof message === 'string') {
      entries.push(JSON.parse(message) as Record<string, unknown>);
    }
  };
  vi.spyOn(console, 'log').mockImplementation(collect);
  vi.spyOn(console, 'warn').mockImplementation(collect);
  vi.spyOn(console, 'error').mockImplementation(collect);
  return entries;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Cloudflare Access authentication', () => {
  it('allows local-bypass when AUTH_BYPASS_FOR_LOCAL_DEV is true', async () => {
    const request = new Request('https://example.com/mcp', {method: 'POST'});
    const result = await verifyCloudflareAccessRequest(request, {
      AUTH_BYPASS_FOR_LOCAL_DEV: 'true',
    });

    expect(result).toEqual({
      ok: true,
      user: {
        email: 'local-dev@localhost',
        subject: 'local-dev',
        authMode: 'local-bypass',
      },
    });
  });

  it('returns misconfigured_auth when Access env vars are missing', async () => {
    const request = new Request('https://example.com/mcp', {method: 'POST'});
    const result = await verifyCloudflareAccessRequest(request, {});

    expect(result).toEqual({
      ok: false,
      status: 500,
      reason: 'misconfigured_auth',
    });
  });

  it('returns missing_access_jwt when cf-access-jwt-assertion header is absent', async () => {
    const request = new Request('https://example.com/mcp', {method: 'POST'});
    const result = await verifyCloudflareAccessRequest(request, {
      ACCESS_TEAM_DOMAIN: 'https://example-team.cloudflareaccess.com',
      ACCESS_POLICY_AUD: 'example-aud-value',
    });

    expect(result).toEqual({
      ok: false,
      status: 401,
      reason: 'missing_access_jwt',
    });
  });

  it('returns invalid_access_jwt for malformed JWT tokens', async () => {
    const request = new Request('https://example.com/mcp', {
      method: 'POST',
      headers: {
        'cf-access-jwt-assertion': 'not-a-valid-jwt',
      },
    });
    const result = await verifyCloudflareAccessRequest(request, {
      ACCESS_TEAM_DOMAIN: 'https://example-team.cloudflareaccess.com',
      ACCESS_POLICY_AUD: 'example-aud-value',
    });

    expect(result).toEqual({
      ok: false,
      status: 403,
      reason: 'invalid_access_jwt',
    });
  });
});

describe('Worker fetch handler routing and credential checks', () => {
  it('returns 404 with matching X-Trace-Id header and body traceId for paths other than /mcp', async () => {
    const logs = captureAuditLogs();
    const request = new Request('https://example.com/health', {method: 'GET'});
    const response = await handleFetch(request, {}, mockCtx);

    expect(response.status).toBe(404);
    const traceId = response.headers.get(TRACE_ID_HEADER);
    expect(traceId).toMatch(UUID_PATTERN);
    await expect(response.json()).resolves.toEqual({
      error: 'Not Found',
      traceId,
    });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      event: 'mcp.request',
      traceId,
      status: 404,
      errorCode: 'not_found',
    });
  });

  it('returns 500 with matching X-Trace-Id header and body traceId when Apple CalDAV secrets are missing', async () => {
    captureAuditLogs();
    const request = new Request('https://example.com/mcp', {method: 'POST'});
    const env: Env = {
      AUTH_BYPASS_FOR_LOCAL_DEV: 'true',
    };
    const response = await handleFetch(request, env, mockCtx);

    expect(response.status).toBe(500);
    const traceId = response.headers.get(TRACE_ID_HEADER);
    expect(traceId).toMatch(UUID_PATTERN);
    await expect(response.json()).resolves.toEqual({
      error: 'Server Misconfiguration',
      reason: 'misconfigured_apple_credentials',
      traceId,
    });
  });

  it('propagates incoming X-Trace-Id to response header, error body, and audit log on auth denial', async () => {
    const logs = captureAuditLogs();
    const request = new Request('https://example.com/mcp', {
      method: 'POST',
      headers: {
        'X-Trace-Id': 'client-trace-401',
        'cf-ray': '8a1b2c3d4e5f6789-NRT',
      },
    });
    const response = await handleFetch(
      request,
      {
        ACCESS_TEAM_DOMAIN: 'https://example-team.cloudflareaccess.com',
        ACCESS_POLICY_AUD: 'example-aud-value',
      },
      mockCtx,
    );

    expect(response.status).toBe(401);
    expect(response.headers.get(TRACE_ID_HEADER)).toBe('client-trace-401');
    await expect(response.json()).resolves.toEqual({
      error: 'Authentication failed',
      reason: 'missing_access_jwt',
      traceId: 'client-trace-401',
    });

    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      event: 'auth.denied',
      traceId: 'client-trace-401',
      cfRay: '8a1b2c3d4e5f6789-NRT',
      status: 'denied',
      httpStatus: 401,
      errorCode: 'missing_access_jwt',
    });
    expect(logs[0].requestId).toMatch(UUID_PATTERN);
  });

  it('extracts traceparent into X-Trace-Id and error body when X-Trace-Id is absent', async () => {
    captureAuditLogs();
    const request = new Request('https://example.com/mcp', {
      method: 'POST',
      headers: {
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
        'cf-access-jwt-assertion': 'invalid-jwt',
      },
    });
    const response = await handleFetch(
      request,
      {
        ACCESS_TEAM_DOMAIN: 'https://example-team.cloudflareaccess.com',
        ACCESS_POLICY_AUD: 'example-aud-value',
      },
      mockCtx,
    );

    expect(response.status).toBe(403);
    expect(response.headers.get(TRACE_ID_HEADER)).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    await expect(response.json()).resolves.toEqual({
      error: 'Authentication failed',
      reason: 'invalid_access_jwt',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    });
  });

  it('propagates X-Trace-Id across Streamable HTTP /mcp requests and audit logs', async () => {
    const logs = captureAuditLogs();
    const request = new Request('https://example.com/mcp', {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'X-Trace-Id': 'mcp-init-trace-001',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: {name: 'test-client', version: '1.0.0'},
        },
      }),
    });

    const env: Env = {
      AUTH_BYPASS_FOR_LOCAL_DEV: 'true',
      APPLE_ID: 'user@example.com',
      APPLE_APP_SPECIFIC_PASSWORD: 'xxxx-xxxx-xxxx-xxxx',
    };

    const response = await handleFetch(request, env, mockCtx);
    expect(response.status).toBe(200);
    expect(response.headers.get(TRACE_ID_HEADER)).toBe('mcp-init-trace-001');

    const authLog = logs.find((entry) => entry.event === 'auth.bypass');
    const requestLog = logs.find((entry) => entry.event === 'mcp.request');
    expect(authLog).toMatchObject({
      event: 'auth.bypass',
      traceId: 'mcp-init-trace-001',
      status: 'ok',
    });
    expect(requestLog).toMatchObject({
      event: 'mcp.request',
      traceId: 'mcp-init-trace-001',
      status: 200,
    });
  });
});
