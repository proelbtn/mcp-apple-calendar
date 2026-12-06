/**
 * Worker bindings, secrets, and environment variables configured in wrangler.jsonc or secrets.
 */
export interface Env {
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_POLICY_AUD?: string;
  ALLOWED_EMAILS?: string;
  AUTH_BYPASS_FOR_LOCAL_DEV?: string;
  APPLE_CALDAV_BASE_URL?: string;
  APPLE_ID?: string;
  APPLE_APP_SPECIFIC_PASSWORD?: string;
}

/**
 * Identity of the caller resolved from Cloudflare Access JWT or local bypass.
 */
export interface AuthenticatedUser {
  readonly email: string;
  readonly subject: string;
  readonly authMode: 'cloudflare-access' | 'local-bypass';
}
