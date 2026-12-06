import {describe, expect, it, vi} from 'vitest';
import {verifyCloudflareAccessRequest} from '../src/auth/access.js';
import {handleFetch} from '../src/index.js';
import {createConsoleAuditLogger} from '../src/observability/audit.js';
import type {Env} from '../src/types.js';

const mockCtx = {} as ExecutionContext;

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
  it('returns 404 for paths other than /mcp', async () => {
    const request = new Request('https://example.com/health', {method: 'GET'});
    const response = await handleFetch(request, {}, mockCtx);

    expect(response.status).toBe(404);
  });

  it('returns 500 when Apple CalDAV secrets are missing', async () => {
    const request = new Request('https://example.com/mcp', {method: 'POST'});
    const env: Env = {
      AUTH_BYPASS_FOR_LOCAL_DEV: 'true',
    };
    const response = await handleFetch(request, env, mockCtx);

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: 'Server Misconfiguration',
      reason: 'misconfigured_apple_credentials',
    });
  });
});

describe('Console audit logger', () => {
  it('emits readable message field and routes to console log/warn/error by status', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const logger = createConsoleAuditLogger();
      logger.log({
        event: 'mcp.request',
        requestId: 'req-1',
        userEmail: 'user@example.com',
        method: 'POST',
        path: '/mcp',
        status: 200,
        durationMs: 12,
      });
      logger.log({
        event: 'auth.denied',
        requestId: 'req-2',
        method: 'GET',
        path: '/mcp',
        status: 'denied',
        reason: 'missing_access_jwt',
        durationMs: 1,
      });
      logger.log({
        event: 'mcp.tool_call',
        requestId: 'req-3',
        userEmail: 'user@example.com',
        toolName: 'update_event',
        status: 'error',
        reason: 'conflict: 412',
        durationMs: 45,
      });

      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(logSpy.mock.calls[0][0] as string)).toMatchObject({
        type: 'audit',
        message: 'mcp.request POST /mcp 200 user@example.com (12ms)',
      });

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(warnSpy.mock.calls[0][0] as string)).toMatchObject({
        type: 'audit',
        message: 'auth.denied GET /mcp denied (1ms): missing_access_jwt',
      });

      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(errorSpy.mock.calls[0][0] as string)).toMatchObject({
        type: 'audit',
        message: 'mcp.tool_call update_event error user@example.com (45ms): conflict: 412',
      });
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});
