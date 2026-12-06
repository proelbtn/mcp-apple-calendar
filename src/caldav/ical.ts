import ICAL from 'ical.js';
import {Rfc6868ParseError, deserializeContentLine, serializeContentLine, unfoldIcsLines, type IcsParameterValue} from './rfc6868.js';
import {CalDAVError, type CalendarEvent, type EditableEventFields, type ICalExtraProperty} from './types.js';

const MAX_RECURRENCE_OCCURRENCES = 500;
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const IDENTIFIER_REGEX = /^[A-Za-z0-9-]+$/;

type JcalProperty = [string, Record<string, string | string[]>, string, ...unknown[]];
type JcalComponent = [string, JcalProperty[], JcalComponent[]];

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

const TYPED_VEVENT_PROPERTIES = new Set(['UID', 'SUMMARY', 'DTSTART', 'DTEND', 'DESCRIPTION', 'LOCATION', 'URL', 'RRULE', 'RECURRENCE-ID']);

function extractExtraProperties(component: ICAL.Component): Readonly<Record<string, readonly ICalExtraProperty[]>> | undefined {
  const result: Record<string, ICalExtraProperty[]> = {};

  for (const prop of component.getAllProperties()) {
    const propName = prop.name.toUpperCase();
    if (TYPED_VEVENT_PROPERTIES.has(propName)) {
      continue;
    }

    const rawValue = prop.getFirstValue();
    const value = rawValue === undefined || rawValue === null ? '' : String(rawValue);

    const jcalProp = prop.toJSON() as [string, Record<string, string | string[]>, ...unknown[]];
    const rawParams = jcalProp[1] ?? {};
    const normalizedParams: Record<string, string | readonly string[]> = {};
    let hasParams = false;
    for (const [paramKey, paramVal] of Object.entries(rawParams)) {
      normalizedParams[paramKey.toUpperCase()] = paramVal;
      hasParams = true;
    }

    const entry: ICalExtraProperty = hasParams ? {value, parameters: normalizedParams} : {value};
    const existing = result[propName];
    if (existing) {
      existing.push(entry);
    } else {
      result[propName] = [entry];
    }
  }

  return Object.keys(result).length > 0 ? result : undefined;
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
  const extraProperties = extractExtraProperties(component);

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
    ...(extraProperties !== undefined ? {extraProperties} : {}),
  };
}

function deserializeIcsToJcal(icsText: string): JcalComponent {
  const lines = unfoldIcsLines(icsText);
  const stack: JcalComponent[] = [];
  const roots: JcalComponent[] = [];

  for (const rawLine of lines) {
    const parsed = deserializeContentLine(rawLine);
    if (parsed.name === 'BEGIN') {
      const compToken = parsed.value.trim();
      if (parsed.group !== undefined || Object.keys(parsed.parameters).length > 0 || !IDENTIFIER_REGEX.test(compToken)) {
        throw new Rfc6868ParseError(`Invalid BEGIN line "${rawLine}"`);
      }
      const comp: JcalComponent = [compToken.toLowerCase(), [], []];
      if (stack.length === 0) {
        roots.push(comp);
      } else {
        stack[stack.length - 1][2].push(comp);
      }
      stack.push(comp);
      continue;
    }

    if (parsed.name === 'END') {
      const compToken = parsed.value.trim().toLowerCase();
      if (parsed.group !== undefined || Object.keys(parsed.parameters).length > 0) {
        throw new Rfc6868ParseError(`Invalid END line "${rawLine}"`);
      }
      const openComp = stack.pop();
      if (openComp === undefined || openComp[0] !== compToken) {
        throw new Rfc6868ParseError(`Mismatched END:${parsed.value}`);
      }
      continue;
    }

    if (stack.length === 0) {
      throw new Rfc6868ParseError(`Property "${parsed.name}" appeared outside a component`);
    }

    const rawValueType = parsed.parameters.VALUE;
    let valueParamSegment = '';
    if (rawValueType !== undefined) {
      if (typeof rawValueType !== 'string' || !IDENTIFIER_REGEX.test(rawValueType)) {
        throw new Rfc6868ParseError(`Invalid VALUE parameter in "${parsed.name}"`);
      }
      valueParamSegment = `;VALUE=${rawValueType.toUpperCase()}`;
    }

    const jcalProp = ICAL.parse.property(`${parsed.name}${valueParamSegment}:${parsed.value}`) as JcalProperty;
    const jcalParams: Record<string, string | string[]> = {};
    if (parsed.group !== undefined) {
      jcalParams.group = parsed.group.toLowerCase();
    }
    for (const [paramKey, paramVal] of Object.entries(parsed.parameters)) {
      if (paramKey === 'VALUE') {
        continue;
      }
      jcalParams[paramKey.toLowerCase()] = typeof paramVal === 'string' ? paramVal : [...paramVal];
    }
    jcalProp[1] = jcalParams;
    stack[stack.length - 1][1].push(jcalProp);
  }

  if (stack.length > 0) {
    throw new Rfc6868ParseError(`Unclosed component "${stack[stack.length - 1][0].toUpperCase()}"`);
  }
  if (roots.length !== 1 || roots[0][0] !== 'vcalendar') {
    throw new Rfc6868ParseError('Expected a single root VCALENDAR component');
  }

  return roots[0];
}

function serializeJcalComponent(component: JcalComponent): string {
  const compName = component[0].toUpperCase();
  const lines: string[] = [`BEGIN:${compName}`];

  for (const prop of component[1]) {
    const [propNameLower, rawParams, valueType, ...values] = prop;
    const bareProp: JcalProperty = prop.length === 3 ? [propNameLower, {}, valueType] : [propNameLower, {}, valueType, ...values];
    const bareLine = ICAL.stringify.property(bareProp, ICAL.design.defaultSet, true);
    const colonIndex = bareLine.indexOf(':');
    const head = colonIndex === -1 ? bareLine : bareLine.slice(0, colonIndex);
    const serializedValue = colonIndex === -1 ? '' : bareLine.slice(colonIndex + 1);

    const valueMarkerIndex = head.indexOf(';VALUE=');
    const emittedValueType = valueMarkerIndex === -1 ? undefined : head.slice(valueMarkerIndex + 7);

    let group: string | undefined;
    const parameters: Record<string, IcsParameterValue> = {};
    if (emittedValueType !== undefined && !('value' in rawParams) && !('VALUE' in rawParams)) {
      parameters.VALUE = emittedValueType;
    }

    for (const [rawKey, rawVal] of Object.entries(rawParams ?? {})) {
      if (rawKey.toLowerCase() === 'group') {
        if (typeof rawVal === 'string' && rawVal !== '') {
          group = rawVal;
        }
        continue;
      }
      parameters[rawKey.toUpperCase()] = rawVal;
    }

    lines.push(
      serializeContentLine({
        ...(group !== undefined ? {group} : {}),
        name: propNameLower.toUpperCase(),
        parameters,
        value: serializedValue,
      }),
    );
  }

  for (const subcomp of component[2] ?? []) {
    lines.push(serializeJcalComponent(subcomp));
  }

  lines.push(`END:${compName}`);
  return lines.join('\r\n');
}

function serializeVCalendarComponent(vcalendar: ICAL.Component): string {
  return serializeJcalComponent(vcalendar.toJSON() as JcalComponent);
}

function parseVCalendarComponent(icsText: string, errorPrefix: string): ICAL.Component {
  try {
    const jcalData = deserializeIcsToJcal(icsText);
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
  return serializeVCalendarComponent(vcalendar);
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

  return serializeVCalendarComponent(vcalendar);
}
