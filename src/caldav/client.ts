import {buildNewEventIcs, mergeUpdateEventIcs, mutateOccurrenceIcs, parseCalendarEventsFromIcs} from './ical.js';
import {
  CalDAVError,
  type AppleCalendar,
  type CalDAVClient,
  type CalendarEvent,
  type CreateEventInput,
  type DeleteEventInput,
  type DeleteEventResult,
  type ListEventsOptions,
  type SearchEventsOptions,
  type UpdateEventInput,
} from './types.js';
import {
  buildCalendarHomePropfindXml,
  buildCalendarQueryReportXml,
  buildCalendarsPropfindXml,
  buildPrincipalPropfindXml,
  normalizeStrongEtag,
  parseCalendarHomeHref,
  parseCalendarQueryReport,
  parseCalendars,
  parsePrincipalHref,
} from './xml.js';

const DEFAULT_BASE_URL = 'https://caldav.icloud.com';
const DEFAULT_MAX_RESULTS = 100;
const MAX_ALLOWED_RESULTS = 500;
const USER_AGENT = 'mcp-apple-calendar/1.0.0';

/**
 * Configuration for creating an iCloud CalDAV client.
 */
export interface CreateCalDAVClientOptions {
  readonly appleId: string;
  readonly appSpecificPassword: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

function encodeBasicAuth(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return `Basic ${btoa(binary)}`;
}

function validateSafeSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new CalDAVError('validation_error', `${label} must not be empty`);
  }
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    /[\u0000-\u001F\u007F]/.test(trimmed)
  ) {
    throw new CalDAVError('validation_error', `${label} contains invalid characters`);
  }
  return trimmed;
}

function ensureTrailingSlash(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}

function extractEventIdFromHref(href: string, fallbackId: string): string {
  const withoutTrailing = href.replace(/\/+$/, '');
  const lastSegment = withoutTrailing.split('/').pop() ?? '';
  if (lastSegment === '') {
    return fallbackId;
  }
  const withoutExt = lastSegment.toLowerCase().endsWith('.ics') ? lastSegment.slice(0, -4) : lastSegment;
  if (withoutExt === '') {
    return fallbackId;
  }
  try {
    return decodeURIComponent(withoutExt);
  } catch {
    return withoutExt;
  }
}

function clampMaxResults(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_MAX_RESULTS;
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new CalDAVError('validation_error', 'maxResults must be a positive integer');
  }
  return Math.min(value, MAX_ALLOWED_RESULTS);
}

function parseIsoDate(value: string, label: string): Date {
  const trimmed = value.trim();
  const parsed = new Date(trimmed);
  if (trimmed === '' || Number.isNaN(parsed.getTime())) {
    throw new CalDAVError('validation_error', `${label} must be a valid ISO 8601 date-time string`);
  }
  return parsed;
}

async function mapHttpError(response: Response, action: string): Promise<CalDAVError> {
  const detail = await response.text().catch(() => '');
  const suffix = detail.trim() !== '' ? `: ${detail.trim().slice(0, 200)}` : '';
  const status = response.status;

  if (status === 401) {
    return new CalDAVError('unauthorized', `CalDAV ${action} failed (401 Unauthorized)`, status);
  }
  if (status === 403) {
    return new CalDAVError('forbidden', `CalDAV ${action} failed (403 Forbidden)`, status);
  }
  if (status === 404) {
    return new CalDAVError('not_found', `CalDAV ${action} failed (404 Not Found)`, status);
  }
  if (status === 409 || status === 412) {
    return new CalDAVError('conflict', `CalDAV ${action} conflicted with a concurrent modification (${status})${suffix}`, status);
  }
  if (status === 400 || status === 422) {
    return new CalDAVError('validation_error', `CalDAV ${action} rejected request (${status})${suffix}`, status);
  }
  return new CalDAVError('upstream_error', `CalDAV ${action} failed with status ${status}${suffix}`, status);
}

function requireStrongEtag(etag: string | undefined): string {
  const normalized = normalizeStrongEtag(etag);
  if (normalized === undefined) {
    throw new CalDAVError('validation_error', 'etag must not be empty');
  }
  return normalized;
}

function sortEventsChronologically(events: CalendarEvent[]): CalendarEvent[] {
  return events.sort((a, b) => {
    const startCompare = a.start.localeCompare(b.start);
    if (startCompare !== 0) {
      return startCompare;
    }
    return a.summary.localeCompare(b.summary);
  });
}

/**
 * Creates a CalDAVClient backed by iCloud CalDAV (or any standard CalDAV server).
 */
export function createCalDAVClient(options: CreateCalDAVClientOptions): CalDAVClient {
  const appleId = options.appleId.trim();
  const password = options.appSpecificPassword.trim();
  if (appleId === '' || password === '') {
    throw new CalDAVError('unauthorized', 'Apple ID and app-specific password must be configured');
  }

  const baseUrl = ensureTrailingSlash(options.baseUrl?.trim() || DEFAULT_BASE_URL);
  const fetchFn = options.fetchImpl ?? fetch;
  const authHeader = encodeBasicAuth(appleId, password);

  let calendarHomePromise: Promise<string> | null = null;

  async function caldavFetch(
    url: string,
    init: {
      readonly method: string;
      readonly headers?: Record<string, string>;
      readonly body?: string;
    },
    action: string,
  ): Promise<Response> {
    const headers = new Headers({
      Authorization: authHeader,
      'User-Agent': USER_AGENT,
      ...(init.headers ?? {}),
    });

    const response = await fetchFn(url, {
      method: init.method,
      headers,
      body: init.body,
    });

    if (!response.ok) {
      throw await mapHttpError(response, action);
    }
    return response;
  }

  async function discoverCalendarHomeUrl(): Promise<string> {
    if (calendarHomePromise !== null) {
      return calendarHomePromise;
    }

    calendarHomePromise = (async () => {
      try {
        const principalResp = await caldavFetch(
          baseUrl,
          {
            method: 'PROPFIND',
            headers: {
              Depth: '0',
              'Content-Type': 'application/xml; charset=utf-8',
            },
            body: buildPrincipalPropfindXml(),
          },
          'principal discovery',
        );
        const principalXml = await principalResp.text();
        const principalHref = parsePrincipalHref(principalXml);
        const principalUrl = new URL(principalHref, baseUrl).toString();

        const homeResp = await caldavFetch(
          principalUrl,
          {
            method: 'PROPFIND',
            headers: {
              Depth: '0',
              'Content-Type': 'application/xml; charset=utf-8',
            },
            body: buildCalendarHomePropfindXml(),
          },
          'calendar home discovery',
        );
        const homeXml = await homeResp.text();
        const homeHref = parseCalendarHomeHref(homeXml);
        return ensureTrailingSlash(new URL(homeHref, principalUrl).toString());
      } catch (error: unknown) {
        calendarHomePromise = null;
        throw error;
      }
    })();

    return calendarHomePromise;
  }

  function buildCalendarCollectionUrl(calendarHomeUrl: string, calendarId: string): string {
    const safeCalendarId = validateSafeSegment(calendarId, 'calendarId');
    return `${ensureTrailingSlash(calendarHomeUrl)}${encodeURIComponent(safeCalendarId)}/`;
  }

  function buildEventResourceUrl(calendarHomeUrl: string, calendarId: string, eventId: string): string {
    const collectionUrl = buildCalendarCollectionUrl(calendarHomeUrl, calendarId);
    const safeEventId = validateSafeSegment(eventId, 'eventId');
    const cleanId = safeEventId.toLowerCase().endsWith('.ics') ? safeEventId.slice(0, -4) : safeEventId;
    return `${collectionUrl}${encodeURIComponent(cleanId)}.ics`;
  }

  async function listCalendars(): Promise<readonly AppleCalendar[]> {
    const homeUrl = await discoverCalendarHomeUrl();
    const response = await caldavFetch(
      homeUrl,
      {
        method: 'PROPFIND',
        headers: {
          Depth: '1',
          'Content-Type': 'application/xml; charset=utf-8',
        },
        body: buildCalendarsPropfindXml(),
      },
      'list calendars',
    );

    const xml = await response.text();
    return parseCalendars(xml, homeUrl);
  }

  async function queryCalendarEvents(
    calendarHomeUrl: string,
    calendarId: string,
    timeMin: Date | undefined,
    timeMax: Date | undefined,
    expandRecurring: boolean,
  ): Promise<readonly CalendarEvent[]> {
    const collectionUrl = buildCalendarCollectionUrl(calendarHomeUrl, calendarId);
    const response = await caldavFetch(
      collectionUrl,
      {
        method: 'REPORT',
        headers: {
          Depth: '1',
          'Content-Type': 'application/xml; charset=utf-8',
        },
        body: buildCalendarQueryReportXml(timeMin, timeMax),
      },
      'query events',
    );

    const xml = await response.text();
    const rawObjects = parseCalendarQueryReport(xml);
    const results: CalendarEvent[] = [];

    for (const obj of rawObjects) {
      const resourceEventId = extractEventIdFromHref(obj.href, '');
      const parsed = parseCalendarEventsFromIcs({
        icsText: obj.calendarData,
        calendarId,
        etag: obj.etag,
        fallbackEventId: resourceEventId === '' ? undefined : resourceEventId,
        expandRecurring,
        rangeStart: timeMin,
        rangeEnd: timeMax,
      });
      results.push(...parsed);
    }

    return results;
  }

  async function resolveTargetCalendarIds(calendarHomeUrl: string, calendarId: string | undefined): Promise<readonly string[]> {
    if (calendarId !== undefined) {
      return [validateSafeSegment(calendarId, 'calendarId')];
    }
    const calendars = await listCalendars();
    // Ensure homeUrl discovery is warmed; calendars comes from homeUrl.
    void calendarHomeUrl;
    return calendars.map((cal) => cal.calendarId);
  }

  async function listEvents(options: ListEventsOptions): Promise<readonly CalendarEvent[]> {
    const timeMin = parseIsoDate(options.timeMin, 'timeMin');
    const timeMax = parseIsoDate(options.timeMax, 'timeMax');
    if (timeMin.getTime() >= timeMax.getTime()) {
      throw new CalDAVError('validation_error', 'timeMin must be earlier than timeMax');
    }

    const maxResults = clampMaxResults(options.maxResults);
    const expandRecurring = options.expandRecurring ?? true;
    const homeUrl = await discoverCalendarHomeUrl();
    const targetCalendarIds = await resolveTargetCalendarIds(homeUrl, options.calendarId);

    const perCalendar = await Promise.all(
      targetCalendarIds.map((id) => queryCalendarEvents(homeUrl, id, timeMin, timeMax, expandRecurring)),
    );

    const allEvents = sortEventsChronologically(perCalendar.flat());
    return allEvents.slice(0, maxResults);
  }

  async function getEvent(calendarId: string, eventId: string): Promise<CalendarEvent> {
    const safeCalendarId = validateSafeSegment(calendarId, 'calendarId');
    const safeEventId = validateSafeSegment(eventId, 'eventId');
    const homeUrl = await discoverCalendarHomeUrl();
    const eventUrl = buildEventResourceUrl(homeUrl, safeCalendarId, safeEventId);

    const response = await caldavFetch(
      eventUrl,
      {
        method: 'GET',
        headers: {
          Accept: 'text/calendar',
          'Accept-Encoding': 'identity',
        },
      },
      'get event',
    );

    const icsText = await response.text();
    const etag = normalizeStrongEtag(response.headers.get('etag'));
    const events = parseCalendarEventsFromIcs({
      icsText,
      calendarId: safeCalendarId,
      etag,
      fallbackEventId: safeEventId,
      expandRecurring: false,
    });

    if (events.length === 0) {
      throw new CalDAVError('not_found', `Event ${safeEventId} contained no VEVENT component`, 404);
    }

    return events.find((event) => event.recurrenceId === undefined) ?? events[0];
  }

  async function searchEvents(options: SearchEventsOptions): Promise<readonly CalendarEvent[]> {
    const query = options.query.trim().toLowerCase();
    if (query === '') {
      throw new CalDAVError('validation_error', 'query must not be empty');
    }

    let timeMin: Date | undefined;
    let timeMax: Date | undefined;
    if (options.timeMin !== undefined || options.timeMax !== undefined) {
      if (options.timeMin === undefined || options.timeMax === undefined) {
        throw new CalDAVError('validation_error', 'Both timeMin and timeMax must be provided when filtering search by time');
      }
      timeMin = parseIsoDate(options.timeMin, 'timeMin');
      timeMax = parseIsoDate(options.timeMax, 'timeMax');
      if (timeMin.getTime() >= timeMax.getTime()) {
        throw new CalDAVError('validation_error', 'timeMin must be earlier than timeMax');
      }
    }

    const maxResults = clampMaxResults(options.maxResults);
    const homeUrl = await discoverCalendarHomeUrl();
    const targetCalendarIds = await resolveTargetCalendarIds(homeUrl, options.calendarId);
    const expandRecurring = timeMin !== undefined && timeMax !== undefined;

    const perCalendar = await Promise.all(
      targetCalendarIds.map((id) => queryCalendarEvents(homeUrl, id, timeMin, timeMax, expandRecurring)),
    );

    const matched = perCalendar.flat().filter((event) => {
      const haystack = [event.summary, event.description ?? '', event.location ?? '', event.structuredLocation?.title ?? '']
        .join('\n')
        .toLowerCase();
      return (!options.recurringOnly || event.isRecurring) && haystack.includes(query);
    });

    return sortEventsChronologically(matched).slice(0, maxResults);
  }

  async function createEvent(input: CreateEventInput): Promise<CalendarEvent> {
    const safeCalendarId = validateSafeSegment(input.calendarId, 'calendarId');
    const eventId = crypto.randomUUID();
    const icsText = buildNewEventIcs(eventId, {
      summary: input.summary,
      recurrenceRule: input.recurrenceRule,
      start: input.start,
      end: input.end,
      allDay: input.allDay,
      description: input.description,
      location: input.location,
      structuredLocation: input.structuredLocation,
      url: input.url,
    });

    const homeUrl = await discoverCalendarHomeUrl();
    const eventUrl = buildEventResourceUrl(homeUrl, safeCalendarId, eventId);

    const response = await caldavFetch(
      eventUrl,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'text/calendar; charset=utf-8',
          'If-None-Match': '*',
        },
        body: icsText,
      },
      'create event',
    );

    const etag = normalizeStrongEtag(response.headers.get('etag'));
    const parsed = parseCalendarEventsFromIcs({
      icsText,
      calendarId: safeCalendarId,
      etag,
      fallbackEventId: eventId,
      expandRecurring: false,
    });

    return parsed[0];
  }

  async function updateEvent(input: UpdateEventInput): Promise<CalendarEvent> {
    const safeCalendarId = validateSafeSegment(input.calendarId, 'calendarId');
    const safeEventId = validateSafeSegment(input.eventId, 'eventId');
    const matchEtag = requireStrongEtag(input.etag);

    const hasEditableField =
      input.summary !== undefined ||
      input.start !== undefined ||
      input.end !== undefined ||
      input.allDay !== undefined ||
      input.description !== undefined ||
      input.location !== undefined ||
      input.structuredLocation !== undefined ||
      input.url !== undefined;

    if (!hasEditableField) {
      throw new CalDAVError('validation_error', 'At least one editable field must be provided to update_event');
    }

    const homeUrl = await discoverCalendarHomeUrl();
    const eventUrl = buildEventResourceUrl(homeUrl, safeCalendarId, safeEventId);

    const existingIcs = await readEventForWrite(eventUrl, matchEtag);
    const occurrence = input.recurrenceId === undefined ? undefined : mutateOccurrenceIcs(existingIcs, input.recurrenceId, input);
    const updatedIcs = occurrence?.icsText ?? mergeUpdateEventIcs(existingIcs, input);
    const newEtag = await putUpdatedEvent(eventUrl, matchEtag, updatedIcs);

    const parsed = parseCalendarEventsFromIcs({
      icsText: updatedIcs,
      calendarId: safeCalendarId,
      etag: newEtag,
      fallbackEventId: safeEventId,
      expandRecurring: false,
    });

    return parsed.find((event) => event.recurrenceId === occurrence?.recurrenceId) ?? parsed[0];
  }

  async function readEventForWrite(eventUrl: string, matchEtag: string): Promise<string> {
    const response = await caldavFetch(
      eventUrl,
      {
        method: 'GET',
        headers: {Accept: 'text/calendar', 'Accept-Encoding': 'identity'},
      },
      'fetch existing event for update',
    );
    const observedEtag = normalizeStrongEtag(response.headers.get('etag'));
    if (observedEtag !== undefined && matchEtag !== observedEtag) {
      throw new CalDAVError('conflict', 'Provided etag does not match current server etag', 412);
    }
    return response.text();
  }

  async function putUpdatedEvent(eventUrl: string, matchEtag: string, icsText: string): Promise<string | undefined> {
    const response = await caldavFetch(
      eventUrl,
      {
        method: 'PUT',
        headers: {'Content-Type': 'text/calendar; charset=utf-8', 'If-Match': matchEtag},
        body: icsText,
      },
      'update event',
    );
    return normalizeStrongEtag(response.headers.get('etag'));
  }

  async function deleteEvent(input: DeleteEventInput): Promise<DeleteEventResult> {
    const safeCalendarId = validateSafeSegment(input.calendarId, 'calendarId');
    const safeEventId = validateSafeSegment(input.eventId, 'eventId');
    const matchEtag = requireStrongEtag(input.etag);
    const homeUrl = await discoverCalendarHomeUrl();
    const eventUrl = buildEventResourceUrl(homeUrl, safeCalendarId, safeEventId);

    if (input.recurrenceId !== undefined) {
      const existingIcs = await readEventForWrite(eventUrl, matchEtag);
      const occurrence = mutateOccurrenceIcs(existingIcs, input.recurrenceId);
      await putUpdatedEvent(eventUrl, matchEtag, occurrence.icsText);
      return {deleted: true, calendarId: safeCalendarId, eventId: safeEventId, recurrenceId: occurrence.recurrenceId};
    }

    await caldavFetch(
      eventUrl,
      {
        method: 'DELETE',
        headers: {
          'If-Match': matchEtag,
        },
      },
      'delete event',
    );

    return {
      deleted: true,
      calendarId: safeCalendarId,
      eventId: safeEventId,
    };
  }

  return {
    listCalendars,
    listEvents,
    getEvent,
    searchEvents,
    createEvent,
    updateEvent,
    deleteEvent,
  };
}
