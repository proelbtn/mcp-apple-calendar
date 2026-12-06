/**
 * Supported audit event categories emitted by the Worker and MCP tools.
 */
export type AuditEventType = 'auth.success' | 'auth.bypass' | 'auth.denied' | 'mcp.request' | 'mcp.tool_call';

/**
 * Structured audit payload recorded to Workers Logs.
 * Never store raw JWTs, cookies, Apple IDs, or upstream secret values here.
 */
export interface AuditLogEntry {
  readonly event: AuditEventType;
  readonly requestId: string;
  readonly userEmail?: string;
  readonly method?: string;
  readonly path?: string;
  readonly toolName?: string;
  readonly status: 'ok' | 'denied' | 'error' | number;
  readonly reason?: string;
  readonly durationMs?: number;
}

/**
 * Abstraction for emitting structured audit events.
 */
export interface AuditLogger {
  log(entry: AuditLogEntry): void;
}

/**
 * Formats a concise human-readable summary for Workers Logs list views.
 */
export function formatAuditMessage(entry: AuditLogEntry): string {
  const parts: string[] = [entry.event];

  if (entry.toolName !== undefined) {
    parts.push(entry.toolName);
  } else if (entry.method !== undefined && entry.path !== undefined) {
    parts.push(`${entry.method} ${entry.path}`);
  }

  parts.push(String(entry.status));

  if (entry.userEmail !== undefined) {
    parts.push(entry.userEmail);
  }
  if (entry.durationMs !== undefined) {
    parts.push(`(${entry.durationMs}ms)`);
  }

  const base = parts.join(' ');
  return entry.reason !== undefined ? `${base}: ${entry.reason}` : base;
}

/**
 * Creates an AuditLogger that writes single-line JSON records to console
 * for ingestion by Cloudflare Workers Logs.
 */
export function createConsoleAuditLogger(): AuditLogger {
  return {
    log(entry: AuditLogEntry): void {
      const record = {
        type: 'audit',
        timestamp: new Date().toISOString(),
        message: formatAuditMessage(entry),
        ...entry,
      };
      const line = JSON.stringify(record);

      if (entry.status === 'error' || (typeof entry.status === 'number' && entry.status >= 500)) {
        console.error(line);
      } else if (entry.status === 'denied' || (typeof entry.status === 'number' && entry.status >= 400)) {
        console.warn(line);
      } else {
        console.log(line);
      }
    },
  };
}
