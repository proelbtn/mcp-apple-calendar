import {describe, expect, it} from 'vitest';
import {verifyCloudflareAccessRequest} from '../src/auth/access.js';
import {handleFetch} from '../src/index.js';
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
