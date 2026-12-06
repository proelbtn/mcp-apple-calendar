import {XMLParser} from 'fast-xml-parser';
import {CalDAVError, type AppleCalendar} from './types.js';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  removeNSPrefix: true,
  parseTagValue: false,
  trimValues: true,
});

/**
 * Raw calendar object returned from a CalDAV REPORT response.
 */
export interface RawCalendarObject {
  readonly href: string;
  readonly etag?: string;
  readonly calendarData: string;
}

function asArray<T>(value: T | readonly T[] | undefined | null): readonly T[] {
  if (value === undefined || value === null) {
    return [];
  }
  return Array.isArray(value) ? (value as readonly T[]) : [value as T];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }
  if (isRecord(value) && typeof value['#text'] === 'string') {
    const trimmed = value['#text'].trim();
    return trimmed === '' ? undefined : trimmed;
  }
  return undefined;
}

function parseXmlDocument(xmlText: string): Record<string, unknown> {
  try {
    const parsed: unknown = xmlParser.parse(xmlText);
    if (!isRecord(parsed)) {
      throw new CalDAVError('parse_error', 'CalDAV XML response was not an object');
    }
    return parsed;
  } catch (error: unknown) {
    if (error instanceof CalDAVError) {
      throw error;
    }
    throw new CalDAVError(
      'parse_error',
      `Failed to parse CalDAV XML response: ${error instanceof Error ? error.message : 'unknown_error'}`,
    );
  }
}

function getMultistatusResponses(parsed: Record<string, unknown>): readonly Record<string, unknown>[] {
  const multistatus = parsed.multistatus;
  if (!isRecord(multistatus)) {
    return [];
  }
  return asArray(multistatus.response).filter(isRecord);
}

function getOkProps(response: Record<string, unknown>): Record<string, unknown> | null {
  const propstats = asArray(response.propstat).filter(isRecord);
  for (const propstat of propstats) {
    const status = extractText(propstat.status) ?? '';
    if (status === '' || status.includes(' 200 ')) {
      if (isRecord(propstat.prop)) {
        return propstat.prop;
      }
    }
  }
  return null;
}

/**
 * Formats a Date into CalDAV UTC timestamp format (YYYYMMDDTHHMMSSZ).
 */
export function formatCalDAVUtcTimestamp(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}` +
    `${pad(date.getUTCMonth() + 1)}` +
    `${pad(date.getUTCDate())}T` +
    `${pad(date.getUTCHours())}` +
    `${pad(date.getUTCMinutes())}` +
    `${pad(date.getUTCSeconds())}Z`
  );
}

/**
 * Builds the XML body for discovering the current-user-principal URL.
 */
export function buildPrincipalPropfindXml(): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<d:propfind xmlns:d="DAV:">',
    '  <d:prop>',
    '    <d:current-user-principal/>',
    '  </d:prop>',
    '</d:propfind>',
  ].join('\n');
}

/**
 * Builds the XML body for discovering the calendar-home-set URL.
 */
export function buildCalendarHomePropfindXml(): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">',
    '  <d:prop>',
    '    <c:calendar-home-set/>',
    '  </d:prop>',
    '</d:propfind>',
  ].join('\n');
}

/**
 * Builds the XML body for listing calendar collections under calendar-home-set.
 */
export function buildCalendarsPropfindXml(): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/">',
    '  <d:prop>',
    '    <d:displayname/>',
    '    <d:resourcetype/>',
    '    <c:supported-calendar-component-set/>',
    '    <c:calendar-description/>',
    '    <a:calendar-color/>',
    '    <d:current-user-privilege-set/>',
    '  </d:prop>',
    '</d:propfind>',
  ].join('\n');
}

/**
 * Builds a CalDAV REPORT calendar-query XML body with an optional UTC time-range filter.
 */
export function buildCalendarQueryReportXml(timeMin?: Date, timeMax?: Date): string {
  const timeRangeAttr =
    timeMin !== undefined && timeMax !== undefined
      ? `<c:time-range start="${formatCalDAVUtcTimestamp(timeMin)}" end="${formatCalDAVUtcTimestamp(timeMax)}"/>`
      : '';

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">',
    '  <d:prop>',
    '    <d:getetag/>',
    '    <c:calendar-data/>',
    '  </d:prop>',
    '  <c:filter>',
    '    <c:comp-filter name="VCALENDAR">',
    timeRangeAttr === ''
      ? '      <c:comp-filter name="VEVENT"/>'
      : `      <c:comp-filter name="VEVENT">\n        ${timeRangeAttr}\n      </c:comp-filter>`,
    '    </c:comp-filter>',
    '  </c:filter>',
    '</c:calendar-query>',
  ].join('\n');
}

/**
 * Parses the current-user-principal href from a PROPFIND response.
 */
export function parsePrincipalHref(xmlText: string): string {
  const parsed = parseXmlDocument(xmlText);
  for (const response of getMultistatusResponses(parsed)) {
    const prop = getOkProps(response);
    if (prop === null) {
      continue;
    }
    const principal = prop['current-user-principal'];
    if (isRecord(principal)) {
      const href = extractText(principal.href);
      if (href !== undefined) {
        return href;
      }
    }
  }
  throw new CalDAVError('parse_error', 'Could not find current-user-principal in CalDAV response');
}

/**
 * Parses the calendar-home-set href from a principal PROPFIND response.
 */
export function parseCalendarHomeHref(xmlText: string): string {
  const parsed = parseXmlDocument(xmlText);
  for (const response of getMultistatusResponses(parsed)) {
    const prop = getOkProps(response);
    if (prop === null) {
      continue;
    }
    const homeSet = prop['calendar-home-set'];
    if (isRecord(homeSet)) {
      const href = extractText(homeSet.href);
      if (href !== undefined) {
        return href;
      }
    }
  }
  throw new CalDAVError('parse_error', 'Could not find calendar-home-set in CalDAV response');
}

function normalizePath(path: string): string {
  const stripped = path.replace(/\/+$/, '');
  return stripped === '' ? '/' : stripped;
}

function hasVeventSupport(prop: Record<string, unknown>): boolean {
  const compSet = prop['supported-calendar-component-set'];
  if (!isRecord(compSet)) {
    return false;
  }
  const comps = asArray(compSet.comp).filter(isRecord);
  return comps.some((comp) => {
    const name = typeof comp['@_name'] === 'string' ? comp['@_name'].toUpperCase() : '';
    return name === 'VEVENT';
  });
}

function isCalendarCollection(prop: Record<string, unknown>): boolean {
  const resourceType = prop.resourcetype;
  if (!isRecord(resourceType)) {
    return false;
  }
  if (!('calendar' in resourceType)) {
    return false;
  }
  if ('schedule-inbox' in resourceType || 'schedule-outbox' in resourceType || 'notification' in resourceType) {
    return false;
  }
  return true;
}

function isReadOnlyCollection(prop: Record<string, unknown>): boolean {
  const privilegeSet = prop['current-user-privilege-set'];
  if (!isRecord(privilegeSet)) {
    return false;
  }
  const privileges = asArray(privilegeSet.privilege).filter(isRecord);
  if (privileges.length === 0) {
    return false;
  }
  const canWrite = privileges.some((priv) => 'write' in priv || 'write-content' in priv || 'all' in priv);
  return !canWrite;
}

function extractCalendarId(href: string, calendarHomeUrl: URL): string | null {
  let resolved: URL;
  try {
    resolved = new URL(href, calendarHomeUrl);
  } catch {
    return null;
  }

  const homePath = normalizePath(calendarHomeUrl.pathname);
  const itemPath = normalizePath(resolved.pathname);
  if (itemPath === homePath) {
    return null;
  }

  const prefix = homePath === '/' ? '/' : `${homePath}/`;
  if (!itemPath.startsWith(prefix)) {
    return null;
  }

  const relative = itemPath.slice(prefix.length).replace(/^\/+|\/+$/g, '');
  if (relative === '' || relative.includes('/')) {
    return null;
  }

  try {
    return decodeURIComponent(relative);
  } catch {
    return relative;
  }
}

/**
 * Parses a Depth: 1 PROPFIND response from calendar-home-set and returns only
 * calendar collections supporting VEVENT (excluding VTODO/inbox/outbox/notifications).
 */
export function parseCalendars(xmlText: string, calendarHomeUrl: string): readonly AppleCalendar[] {
  const parsed = parseXmlDocument(xmlText);
  const homeUrl = new URL(calendarHomeUrl);
  const calendars: AppleCalendar[] = [];

  for (const response of getMultistatusResponses(parsed)) {
    const href = extractText(response.href);
    if (href === undefined) {
      continue;
    }

    const calendarId = extractCalendarId(href, homeUrl);
    if (calendarId === null) {
      continue;
    }

    const prop = getOkProps(response);
    if (prop === null) {
      continue;
    }

    if (!isCalendarCollection(prop) || !hasVeventSupport(prop)) {
      continue;
    }

    const name = extractText(prop.displayname) ?? calendarId;
    const color = extractText(prop['calendar-color']);
    const description = extractText(prop['calendar-description']);
    const readOnly = isReadOnlyCollection(prop);

    calendars.push({
      calendarId,
      name,
      ...(color !== undefined ? {color} : {}),
      ...(description !== undefined ? {description} : {}),
      readOnly,
    });
  }

  return calendars;
}

/**
 * Strips any weak validator prefix (`W/`) from an ETag so it can be used in strong comparisons (`If-Match`).
 */
export function normalizeStrongEtag(etag: string | null | undefined): string | undefined {
  if (etag === null || etag === undefined) {
    return undefined;
  }
  const trimmed = etag.trim().replace(/^w\//i, '');
  return trimmed === '' ? undefined : trimmed;
}

/**
 * Parses a CalDAV REPORT calendar-query response into raw calendar object entries.
 */
export function parseCalendarQueryReport(xmlText: string): readonly RawCalendarObject[] {
  const parsed = parseXmlDocument(xmlText);
  const objects: RawCalendarObject[] = [];

  for (const response of getMultistatusResponses(parsed)) {
    const href = extractText(response.href);
    if (href === undefined) {
      continue;
    }

    const prop = getOkProps(response);
    if (prop === null) {
      continue;
    }

    const calendarData = extractText(prop['calendar-data']);
    if (calendarData === undefined) {
      continue;
    }

    const etag = normalizeStrongEtag(extractText(prop.getetag));
    objects.push({
      href,
      ...(etag !== undefined ? {etag} : {}),
      calendarData,
    });
  }

  return objects;
}
