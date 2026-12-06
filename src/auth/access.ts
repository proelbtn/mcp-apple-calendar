import {createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey} from 'jose';
import type {AuthenticatedUser, Env} from '../types.js';

/**
 * Reason codes emitted when Cloudflare Access authentication fails.
 */
export type AccessDenialReason = 'misconfigured_auth' | 'missing_access_jwt' | 'invalid_access_jwt' | 'email_not_allowed';

/**
 * Result returned by verifyCloudflareAccessRequest.
 */
export type AccessAuthResult =
  | {readonly ok: true; readonly user: AuthenticatedUser}
  | {readonly ok: false; readonly status: 401 | 403 | 500; readonly reason: AccessDenialReason};

const jwksCache = new Map<string, JWTVerifyGetKey>();

function normalizeTeamDomain(rawDomain: string): string {
  return rawDomain.trim().replace(/\/+$/, '');
}

function getRemoteJwks(teamDomain: string): JWTVerifyGetKey {
  const cached = jwksCache.get(teamDomain);
  if (cached !== undefined) {
    return cached;
  }
  const jwksUrl = new URL('/cdn-cgi/access/certs', `${teamDomain}/`);
  const jwks = createRemoteJWKSet(jwksUrl);
  jwksCache.set(teamDomain, jwks);
  return jwks;
}

function parseAllowedEmails(rawAllowedEmails: string | undefined): Set<string> | null {
  if (rawAllowedEmails === undefined) {
    return null;
  }
  const trimmed = rawAllowedEmails.trim();
  if (trimmed === '') {
    return null;
  }
  const emails = trimmed
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== '');
  return new Set(emails);
}

/**
 * Verifies the incoming request against Cloudflare Access JWT assertions
 * (or returns a local development user when AUTH_BYPASS_FOR_LOCAL_DEV is 'true').
 */
export async function verifyCloudflareAccessRequest(request: Request, env: Env): Promise<AccessAuthResult> {
  if (env.AUTH_BYPASS_FOR_LOCAL_DEV === 'true') {
    return {
      ok: true,
      user: {
        email: 'local-dev@localhost',
        subject: 'local-dev',
        authMode: 'local-bypass',
      },
    };
  }

  const rawTeamDomain = env.ACCESS_TEAM_DOMAIN?.trim() ?? '';
  const policyAud = env.ACCESS_POLICY_AUD?.trim() ?? '';
  if (rawTeamDomain === '' || policyAud === '') {
    return {ok: false, status: 500, reason: 'misconfigured_auth'};
  }

  const teamDomain = normalizeTeamDomain(rawTeamDomain);
  const token = request.headers.get('cf-access-jwt-assertion')?.trim() ?? '';
  if (token === '') {
    return {ok: false, status: 401, reason: 'missing_access_jwt'};
  }

  const keyResolver = getRemoteJwks(teamDomain);

  let emailClaim: string;
  let subjectClaim: string;
  try {
    const {payload} = await jwtVerify(token, keyResolver, {
      issuer: teamDomain,
      audience: policyAud,
    });

    if (typeof payload.email !== 'string' || payload.email.trim() === '') {
      return {ok: false, status: 403, reason: 'invalid_access_jwt'};
    }
    emailClaim = payload.email.trim().toLowerCase();
    subjectClaim = typeof payload.sub === 'string' && payload.sub.trim() !== '' ? payload.sub.trim() : emailClaim;
  } catch {
    return {ok: false, status: 403, reason: 'invalid_access_jwt'};
  }

  const allowedEmails = parseAllowedEmails(env.ALLOWED_EMAILS);
  if (allowedEmails !== null && !allowedEmails.has(emailClaim)) {
    return {ok: false, status: 403, reason: 'email_not_allowed'};
  }

  return {
    ok: true,
    user: {
      email: emailClaim,
      subject: subjectClaim,
      authMode: 'cloudflare-access',
    },
  };
}
