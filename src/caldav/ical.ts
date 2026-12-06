import ICAL from 'ical.js';
import {CalDAVError, type CalendarEvent, type EditableEventFields} from './types.js';

const MAX_RECURRENCE_OCCURRENCES = 500;
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Options for parsing calendar events from raw iCalendar text.
 */
export interface ParseIcsOptions {
  readonly icsText: string;
  readonly calendarId: string;
  readonly etag?: string;
  readonly fallbackEventId?: string;
  readonly expandRecurring?: boolean;
  readonly rangeStart?: Date;
  readonly rangeEnd?: Date;
}

function registerVTimezones(vcalendar: ICAL.Component): void {
  const vtimezones = vcalendar.getAllSubcomponents('vtimezone');
  for (const vtz of vtimezones) {
    const tzid = vtz.getFirstPropertyValue('tzid');
    if (typeof tzid === 'string' && tzid.trim() !== '' && !ICAL.TimezoneService.has(tzid)) {
      ICAL.TimezoneService.register(new ICAL.Timezone(vtz));
    }
  }
}

function formatDateOnly(time: ICAL.Time): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${String(time.year).padStart(4, '0')}-${pad(time.month)}-${pad(time.day)}`;
}

function formatIcalTime(time: ICAL.Time): string {
  if (time.isDate) {
    return formatDateOnly(time);
  }
  return time.toJSDate().toISOString();
}

function timeToInstantMs(time: ICAL.Time, isEnd = false): number {
  if (time.isDate) {
    const ms = Date.UTC(time.year, time.month - 1, time.day, 0, 0, 0, 0);
    return isEnd ? ms : ms;
  }
  return time.toJSDate().getTime();
}

function overlapsRange(start: ICAL.Time, end: ICAL.Time, rangeStart?: Date, rangeEnd?: Date): boolean {
  if (rangeStart === undefined || rangeEnd === undefined) {
    return true;
  }
  const startMs = timeToInstantMs(start);
  const endMs = Math.max(timeToInstantMs(end, true), startMs + 1);
  return endMs > rangeStart.getTime() && startMs < rangeEnd.getTime();
}

function getOptionalStringProp(component: ICAL.Component, name: string): string | undefined {
  const value = component.getFirstPropertyValue(name);
  if (typeof value === 'string' && value !== '') {
    return value;
  }
  return undefined;
}

function getRecurrenceRuleString(component: ICAL.Component): string | undefined {
  const prop = component.getFirstProperty('rrule');
  if (prop === null || prop === undefined) {
    return undefined;
  }
  const val = prop.getFirstValue();
  return val !== null && val !== undefined ? String(val) : undefined;
}

function buildCalendarEventRecord(
  event: ICAL.Event,
  component: ICAL.Component,
  startDate: ICAL.Time,
  endDate: ICAL.Time,
  options: {
    readonly calendarId: string;
    readonly eventId: string;
    readonly etag?: string;
    readonly isRecurring: boolean;
    readonly recurrenceId?: string;
    readonly recurrenceRule?: string;
  },
): CalendarEvent {
  const allDay = Boolean(startDate.isDate);
  const url = getOptionalStringProp(component, 'url');
  const description = event.description || undefined;
  const location = event.location || undefined;

  return {
    calendarId: options.calendarId,
    eventId: options.eventId,
    ...(options.etag !== undefined ? {etag: options.etag} : {}),
    summary: event.summary || '',
    start: formatIcalTime(startDate),
    end: formatIcalTime(endDate),
    allDay,
    ...(description !== undefined ? {description} : {}),
    ...(location !== undefined ? {location} : {}),
    ...(url !== undefined ? {url} : {}),
    ...(options.recurrenceRule !== undefined ? {recurrenceRule: options.recurrenceRule} : {}),
    isRecurring: options.isRecurring,
    ...(options.recurrenceId !== undefined ? {recurrenceId: options.recurrenceId} : {}),
  };
}

function parseVCalendarComponent(icsText: string, errorPrefix: string): ICAL.Component {
  try {
    const jcalData = ICAL.parse(icsText) as string | unknown[];
    const vcalendar = new ICAL.Component(jcalData);
    registerVTimezones(vcalendar);
    return vcalendar;
  } catch (error: unknown) {
    throw new CalDAVError('parse_error', `${errorPrefix}: ${error instanceof Error ? error.message : 'unknown_error'}`);
  }
}

/**
 * Parses a raw iCalendar (.ics) document into normalized UTC CalendarEvent records.
 */
export function parseCalendarEventsFromIcs(options: ParseIcsOptions): readonly CalendarEvent[] {
  const vcalendar = parseVCalendarComponent(options.icsText, 'Failed to parse iCalendar payload');

  const vevents = vcalendar.getAllSubcomponents('vevent');
  if (vevents.length === 0) {
    return [];
  }

  const masterUids = new Set<string>();
  for (const comp of vevents) {
    const ev = new ICAL.Event(comp);
    if (!ev.isRecurrenceException() && ev.uid) {
      masterUids.add(ev.uid);
    }
  }

  const results: CalendarEvent[] = [];
  const expand = options.expandRecurring ?? false;

  for (const comp of vevents) {
    const event = new ICAL.Event(comp);
    const eventId = options.fallbackEventId ?? event.uid;
    if (!eventId) {
      continue;
    }

    const isException = event.isRecurrenceException();
    if (expand && isException && event.uid && masterUids.has(event.uid)) {
      // Handled via master event.getOccurrenceDetails() during expansion.
      continue;
    }

    const recurrenceRule = getRecurrenceRuleString(comp);
    const isRecurring = event.isRecurring() || isException;

    if (expand && event.isRecurring() && options.rangeStart !== undefined && options.rangeEnd !== undefined) {
      const iterator = event.iterator();
      let count = 0;
      let next: ICAL.Time | null | undefined;

      while (count < MAX_RECURRENCE_OCCURRENCES && (next = iterator.next()) != null) {
        count += 1;
        if (timeToInstantMs(next) >= options.rangeEnd.getTime()) {
          break;
        }

        const details = event.getOccurrenceDetails(next);
        const occStart = details.startDate;
        const occEnd = details.endDate;
        if (!overlapsRange(occStart, occEnd, options.rangeStart, options.rangeEnd)) {
          continue;
        }

        const detailItem = details.item;
        const occRecurrenceId = detailItem.isRecurrenceException()
          ? formatIcalTime(detailItem.recurrenceId)
          : formatIcalTime(details.recurrenceId);

        results.push(
          buildCalendarEventRecord(detailItem, detailItem.component, occStart, occEnd, {
            calendarId: options.calendarId,
            eventId,
            etag: options.etag,
            isRecurring: true,
            recurrenceId: occRecurrenceId,
            recurrenceRule,
          }),
        );
      }
      continue;
    }

    if (
      options.rangeStart !== undefined &&
      options.rangeEnd !== undefined &&
      !event.isRecurring() &&
      !overlapsRange(event.startDate, event.endDate, options.rangeStart, options.rangeEnd)
    ) {
      continue;
    }

    const recurrenceId = isException ? formatIcalTime(event.recurrenceId) : undefined;
    results.push(
      buildCalendarEventRecord(event, comp, event.startDate, event.endDate, {
        calendarId: options.calendarId,
        eventId,
        etag: options.etag,
        isRecurring,
        recurrenceId,
        recurrenceRule,
      }),
    );
  }

  return results;
}

function parseInputIcalTime(value: string, allDay: boolean, label: string): ICAL.Time {
  const trimmed = value.trim();
  if (allDay) {
    const datePart = DATE_ONLY_REGEX.test(trimmed) ? trimmed : '';
    if (datePart === '') {
      throw new CalDAVError('validation_error', `${label} must be formatted as YYYY-MM-DD when allDay is true`);
    }
    try {
      return ICAL.Time.fromDateString(datePart);
    } catch {
      throw new CalDAVError('validation_error', `${label} is not a valid calendar date`);
    }
  }

  if (DATE_ONLY_REGEX.test(trimmed)) {
    throw new CalDAVError('validation_error', `${label} must be a full ISO 8601 date-time string when allDay is false`);
  }
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    throw new CalDAVError('validation_error', `${label} must be a valid ISO 8601 date-time string`);
  }
  return ICAL.Time.fromJSDate(date, true);
}

function assertStartBeforeEnd(start: ICAL.Time, end: ICAL.Time): void {
  if (timeToInstantMs(start) >= timeToInstantMs(end, true)) {
    throw new CalDAVError('validation_error', 'start must be strictly earlier than end');
  }
}

function setTimeProperty(component: ICAL.Component, propName: 'dtstart' | 'dtend' | 'dtstamp', time: ICAL.Time): void {
  component.removeAllProperties(propName);
  const prop = new ICAL.Property(propName, component);
  prop.setValue(time);
  component.addProperty(prop);
}

function applyOptionalStringProp(
  component: ICAL.Component,
  propName: 'description' | 'location' | 'url',
  value: string | null | undefined,
): void {
  if (value === undefined) {
    return;
  }
  component.removeAllProperties(propName);
  if (value === null || value === '') {
    return;
  }
  component.addPropertyWithValue(propName, value);
}

/**
 * Builds an RFC 5545 VCALENDAR string for a newly created event from allowlisted fields.
 */
export function buildNewEventIcs(
  eventId: string,
  fields: {
    readonly summary: string;
    readonly start: string;
    readonly end: string;
    readonly allDay?: boolean;
    readonly description?: string | null;
    readonly location?: string | null;
    readonly url?: string | null;
  },
): string {
  const summary = fields.summary.trim();
  if (summary === '') {
    throw new CalDAVError('validation_error', 'summary must not be empty');
  }

  const allDay = fields.allDay ?? false;
  const startTime = parseInputIcalTime(fields.start, allDay, 'start');
  const endTime = parseInputIcalTime(fields.end, allDay, 'end');
  assertStartBeforeEnd(startTime, endTime);

  const vcalendar = new ICAL.Component(['vcalendar', [], []]);
  vcalendar.addPropertyWithValue('version', '2.0');
  vcalendar.addPropertyWithValue('prodid', '-//mcp-apple-calendar//CalDAV Client//EN');
  vcalendar.addPropertyWithValue('calscale', 'GREGORIAN');

  const vevent = new ICAL.Component('vevent');
  vevent.addPropertyWithValue('uid', eventId);
  setTimeProperty(vevent, 'dtstamp', ICAL.Time.fromJSDate(new Date(), true));
  setTimeProperty(vevent, 'dtstart', startTime);
  setTimeProperty(vevent, 'dtend', endTime);
  vevent.addPropertyWithValue('summary', summary);
  vevent.addPropertyWithValue('sequence', 0);

  applyOptionalStringProp(vevent, 'description', fields.description);
  applyOptionalStringProp(vevent, 'location', fields.location);
  applyOptionalStringProp(vevent, 'url', fields.url);

  vcalendar.addSubcomponent(vevent);
  return quoteCaretEscapedParameters(vcalendar.toString());
}

const utf8Encoder = new TextEncoder();

/**
 * Folds a single logical iCalendar content line to at most 75 UTF-8 octets per
 * physical line, as specified in RFC 5545 Section 3.1, without splitting multi-byte
 * UTF-8 characters.
 */
function foldIcsLine(line: string, lineEnding: string): string {
  if (utf8Encoder.encode(line).length <= 75) {
    return line;
  }

  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;
  let maxBytes = 75;

  for (const ch of line) {
    const chBytes = utf8Encoder.encode(ch).length;
    if (currentBytes + chBytes > maxBytes && current.length > 0) {
      chunks.push(current);
      current = ` ${ch}`;
      currentBytes = 1 + chBytes;
      maxBytes = 75;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks.join(lineEnding);
}

/**
 * Splits a property's parameter section (after the property name, starting with `;`)
 * into individual `NAME=VALUE` segments while respecting quoted strings (RFC 5545 Section 3.2),
 * and wraps unquoted parameter values containing RFC 6868 caret escapes (`^`) in double quotes.
 */
function quoteCaretEscapedParamSection(paramSection: string): string {
  const segments: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < paramSection.length; i += 1) {
    const ch = paramSection[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === ';' && !inQuotes) {
      if (current.length > 0) {
        segments.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) {
    segments.push(current);
  }

  const fixedSegments = segments.map((seg) => {
    const eqIndex = seg.indexOf('=');
    if (eqIndex === -1) return seg;
    const name = seg.slice(0, eqIndex);
    const val = seg.slice(eqIndex + 1);
    if (!val.startsWith('"') && val.includes('^')) {
      return `${name}="${val}"`;
    }
    return seg;
  });

  return fixedSegments.length > 0 ? `;${fixedSegments.join(';')}` : '';
}

/**
 * Ensures any unquoted parameter value containing RFC 6868 caret escapes (e.g. `^n`)
 * is wrapped in double quotes, and re-folds lines to 75 UTF-8 octets per RFC 5545 Section 3.1.
 */
function quoteCaretEscapedParameters(icsText: string): string {
  const lineEnding = icsText.includes('\r\n') ? '\r\n' : '\n';
  const unfolded = icsText.replace(/\r\n[ \t]|\n[ \t]/g, '');
  const lines = unfolded.split(/\r\n|\n|\r/);

  const fixedLines = lines.map((line) => {
    let inQuotes = false;
    let colonIndex = -1;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === ':' && !inQuotes) {
        colonIndex = i;
        break;
      }
    }
    if (colonIndex === -1) return foldIcsLine(line, lineEnding);

    const head = line.slice(0, colonIndex);
    const semiIndex = head.indexOf(';');
    if (semiIndex === -1 || !head.includes('^')) {
      return foldIcsLine(line, lineEnding);
    }

    const propName = head.slice(0, semiIndex);
    const paramSection = head.slice(semiIndex);
    const fixedParams = quoteCaretEscapedParamSection(paramSection);
    const value = line.slice(colonIndex);

    return foldIcsLine(`${propName}${fixedParams}${value}`, lineEnding);
  });

  return fixedLines.join(lineEnding);
}

/**
 * Applies a partial update to an existing .ics document, touching ONLY allowlisted fields
 * while preserving all other properties and subcomponents (RRULE, VALARM, ATTENDEE, X-APPLE-*, etc.).
 */
export function mergeUpdateEventIcs(existingIcs: string, fields: EditableEventFields): string {
  const vcalendar = parseVCalendarComponent(existingIcs, 'Failed to parse existing iCalendar payload');

  const vevents = vcalendar.getAllSubcomponents('vevent');
  if (vevents.length === 0) {
    throw new CalDAVError('not_found', 'Existing calendar object does not contain a VEVENT', 404);
  }

  const targetComp = vevents.find((comp) => !new ICAL.Event(comp).isRecurrenceException()) ?? vevents[0];
  const existingEvent = new ICAL.Event(targetComp);

  if (fields.summary !== undefined) {
    const trimmed = fields.summary.trim();
    if (trimmed === '') {
      throw new CalDAVError('validation_error', 'summary must not be empty');
    }
    targetComp.updatePropertyWithValue('summary', trimmed);
  }

  const currentAllDay = Boolean(existingEvent.startDate.isDate);
  const targetAllDay = fields.allDay ?? currentAllDay;

  if (fields.start !== undefined || fields.end !== undefined || fields.allDay !== undefined) {
    let nextStart: ICAL.Time;
    if (fields.start !== undefined) {
      nextStart = parseInputIcalTime(fields.start, targetAllDay, 'start');
    } else if (targetAllDay && !currentAllDay) {
      nextStart = ICAL.Time.fromDateString(existingEvent.startDate.toJSDate().toISOString().slice(0, 10));
    } else if (!targetAllDay && currentAllDay) {
      const iso = `${formatDateOnly(existingEvent.startDate)}T00:00:00.000Z`;
      nextStart = ICAL.Time.fromJSDate(new Date(iso), true);
    } else {
      nextStart = existingEvent.startDate.isDate ? existingEvent.startDate : ICAL.Time.fromJSDate(existingEvent.startDate.toJSDate(), true);
    }

    let nextEnd: ICAL.Time;
    if (fields.end !== undefined) {
      nextEnd = parseInputIcalTime(fields.end, targetAllDay, 'end');
    } else if (targetAllDay && !currentAllDay) {
      const endDate = existingEvent.endDate.toJSDate();
      const nextDay = new Date(Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate() + 1));
      nextEnd = ICAL.Time.fromDateString(nextDay.toISOString().slice(0, 10));
    } else if (!targetAllDay && currentAllDay) {
      const iso = `${formatDateOnly(existingEvent.endDate)}T00:00:00.000Z`;
      nextEnd = ICAL.Time.fromJSDate(new Date(iso), true);
    } else {
      nextEnd = existingEvent.endDate.isDate ? existingEvent.endDate : ICAL.Time.fromJSDate(existingEvent.endDate.toJSDate(), true);
    }

    assertStartBeforeEnd(nextStart, nextEnd);
    targetComp.removeAllProperties('duration');
    setTimeProperty(targetComp, 'dtstart', nextStart);
    setTimeProperty(targetComp, 'dtend', nextEnd);
  }

  applyOptionalStringProp(targetComp, 'description', fields.description);
  applyOptionalStringProp(targetComp, 'location', fields.location);
  applyOptionalStringProp(targetComp, 'url', fields.url);

  setTimeProperty(targetComp, 'dtstamp', ICAL.Time.fromJSDate(new Date(), true));

  const currentSeq = Number(targetComp.getFirstPropertyValue('sequence') ?? 0);
  const nextSeq = Number.isFinite(currentSeq) ? currentSeq + 1 : 1;
  targetComp.updatePropertyWithValue('sequence', nextSeq);

  return quoteCaretEscapedParameters(vcalendar.toString());
}
