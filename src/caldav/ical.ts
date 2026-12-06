import ICAL from 'ical.js';
import {Rfc6868ParseError, deserializeContentLine, serializeContentLine, unfoldIcsLines, type IcsParameterValue} from './rfc6868.js';
import {
  CalDAVError,
  type CalendarEvent,
  type EditableEventFields,
  type ICalExtraProperty,
  type StructuredLocation,
  type StructuredLocationInput,
} from './types.js';

const MAX_RECURRENCE_OCCURRENCES = 500;
const MAX_RECURRENCE_STEPS = 100_000;
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const IDENTIFIER_REGEX = /^[A-Za-z0-9-]+$/;
const GEO_URI_REGEX = /^geo:([-+]?\d+(?:\.\d+)?),([-+]?\d+(?:\.\d+)?)(?:,[-+]?\d+(?:\.\d+)?)?(?:;.*)?$/i;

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

function getCaseInsensitiveParam(params: Record<string, string | string[]>, targetKey: string): string | undefined {
  for (const [key, value] of Object.entries(params)) {
    if (key.toLowerCase() === targetKey && typeof value === 'string' && value !== '') {
      return value;
    }
  }
  return undefined;
}

function extractStructuredLocation(component: ICAL.Component): StructuredLocation | undefined {
  const prop = component.getFirstProperty('x-apple-structured-location');
  if (prop === null || prop === undefined) {
    return undefined;
  }

  const rawValue = prop.getFirstValue();
  if (typeof rawValue !== 'string') {
    return undefined;
  }

  const match = GEO_URI_REGEX.exec(rawValue.trim());
  if (match === null) {
    return undefined;
  }

  const latitude = Number(match[1]);
  const longitude = Number(match[2]);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    return undefined;
  }

  const jcalProp = prop.toJSON() as [string, Record<string, string | string[]>, ...unknown[]];
  const rawParams = jcalProp[1] ?? {};
  const title = getCaseInsensitiveParam(rawParams, 'x-title');
  const rawRadius = getCaseInsensitiveParam(rawParams, 'x-apple-radius');
  let radius: number | undefined;
  if (rawRadius !== undefined) {
    const parsedRadius = Number(rawRadius);
    if (Number.isFinite(parsedRadius) && parsedRadius >= 0) {
      radius = parsedRadius;
    }
  }

  return {
    ...(title !== undefined ? {title} : {}),
    latitude,
    longitude,
    ...(radius !== undefined ? {radius} : {}),
  };
}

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
  const structuredLocation = extractStructuredLocation(component);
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
    ...(structuredLocation !== undefined ? {structuredLocation} : {}),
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

  const masterRules = new Map<string, string | undefined>();
  const exceptionsByUid = new Map<string, Set<string>>();
  for (const comp of vevents) {
    const ev = new ICAL.Event(comp);
    if (ev.isRecurrenceException()) {
      const ids = exceptionsByUid.get(ev.uid) ?? new Set<string>();
      ids.add(formatIcalTime(ev.recurrenceId));
      exceptionsByUid.set(ev.uid, ids);
    } else if (ev.uid) {
      masterRules.set(ev.uid, getRecurrenceRuleString(comp));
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
    if (expand && isException && comp.getFirstPropertyValue('status') === 'CANCELLED') {
      continue;
    }

    const recurrenceRule = isException ? masterRules.get(event.uid) : getRecurrenceRuleString(comp);
    const isRecurring = event.isRecurring() || isException;

    if (expand && event.isRecurring() && options.rangeStart !== undefined && options.rangeEnd !== undefined) {
      const iterator = event.iterator();
      let count = 0;
      for (let step = 0; step < MAX_RECURRENCE_STEPS && count < MAX_RECURRENCE_OCCURRENCES; step += 1) {
        const next = iterator.next();
        if (next == null) {
          break;
        }
        if (timeToInstantMs(next) >= options.rangeEnd.getTime()) {
          break;
        }

        const recurrenceId = formatIcalTime(next);
        // Detached instances are evaluated by their actual dates, even when the original date is outside the range.
        if (exceptionsByUid.get(event.uid)?.has(recurrenceId)) {
          continue;
        }
        const details = event.getOccurrenceDetails(next);
        const detailItem = details.item;
        if (detailItem.isRecurrenceException() && detailItem.component.getFirstPropertyValue('status') === 'CANCELLED') {
          continue;
        }
        const occStart = details.startDate;
        const occEnd = details.endDate;
        if (!overlapsRange(occStart, occEnd, options.rangeStart, options.rangeEnd)) {
          continue;
        }

        count += 1;
        results.push(
          buildCalendarEventRecord(detailItem, detailItem.component, occStart, occEnd, {
            calendarId: options.calendarId,
            eventId,
            etag: options.etag,
            isRecurring: true,
            recurrenceId,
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

  return expand ? results.sort((a, b) => a.start.localeCompare(b.start)) : results;
}

function parseInputIcalTime(value: string, allDay: boolean, label: string): ICAL.Time {
  const trimmed = value.trim();
  if (allDay) {
    const datePart = DATE_ONLY_REGEX.test(trimmed) ? trimmed : '';
    if (datePart === '') {
      throw new CalDAVError('validation_error', `${label} must be formatted as YYYY-MM-DD when allDay is true`);
    }
    try {
      const date = ICAL.Time.fromDateString(datePart);
      if (formatDateOnly(date) !== datePart) {
        throw new Error('Date is out of range');
      }
      return date;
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

function addTimeProperty(component: ICAL.Component, propName: string, time: ICAL.Time): void {
  const prop = new ICAL.Property(propName, component);
  prop.setValue(time);
  if (!time.isDate && time.zone !== ICAL.Timezone.utcTimezone && time.zone !== ICAL.Timezone.localTimezone) {
    prop.setParameter('tzid', time.zone.tzid);
  }
  component.addProperty(prop);
}

function setTimeProperty(component: ICAL.Component, propName: 'dtstart' | 'dtend' | 'dtstamp', time: ICAL.Time): void {
  component.removeAllProperties(propName);
  addTimeProperty(component, propName, time);
}

function applyOptionalStringProp(component: ICAL.Component, propName: 'description' | 'url', value: string | null | undefined): void {
  if (value === undefined) {
    return;
  }
  component.removeAllProperties(propName);
  if (value === null || value === '') {
    return;
  }
  component.addPropertyWithValue(propName, value);
}

function buildStructuredLocationProperty(component: ICAL.Component, input: StructuredLocationInput): ICAL.Property {
  const title = input.title.trim();
  if (title === '') {
    throw new CalDAVError('validation_error', 'structuredLocation.title must not be empty');
  }
  if (!Number.isFinite(input.latitude) || input.latitude < -90 || input.latitude > 90) {
    throw new CalDAVError('validation_error', 'structuredLocation.latitude must be a finite number between -90 and 90');
  }
  if (!Number.isFinite(input.longitude) || input.longitude < -180 || input.longitude > 180) {
    throw new CalDAVError('validation_error', 'structuredLocation.longitude must be a finite number between -180 and 180');
  }
  if (input.radius !== undefined && (!Number.isFinite(input.radius) || input.radius < 0)) {
    throw new CalDAVError('validation_error', 'structuredLocation.radius must be a non-negative finite number');
  }

  const params: Record<string, string> = {};
  if (input.radius !== undefined) {
    params['x-apple-radius'] = String(input.radius);
  }
  params['x-apple-referenceframe'] = '1';
  params['x-title'] = title;

  return new ICAL.Property(['x-apple-structured-location', params, 'uri', `geo:${input.latitude},${input.longitude}`], component);
}

function applyLocationProperties(
  component: ICAL.Component,
  location: string | null | undefined,
  structuredLocation: StructuredLocationInput | null | undefined,
): void {
  const isClearingLocation = location === '' || location === null;
  const hasStructuredLocation = structuredLocation !== undefined && structuredLocation !== null;

  if (isClearingLocation && hasStructuredLocation) {
    throw new CalDAVError('validation_error', 'location cannot be empty ("") when structuredLocation is provided');
  }

  if (location === undefined && structuredLocation === undefined) {
    return;
  }

  if (isClearingLocation || structuredLocation === null) {
    component.removeAllProperties('location');
    component.removeAllProperties('x-apple-structured-location');
    return;
  }

  if (location !== undefined && !hasStructuredLocation) {
    component.removeAllProperties('location');
    component.addPropertyWithValue('location', location);
    component.removeAllProperties('x-apple-structured-location');
    return;
  }

  if (location === undefined && hasStructuredLocation) {
    component.removeAllProperties('location');
    component.removeAllProperties('x-apple-structured-location');
    component.addProperty(buildStructuredLocationProperty(component, structuredLocation));
    return;
  }

  if (location !== undefined && hasStructuredLocation) {
    component.removeAllProperties('location');
    component.addPropertyWithValue('location', location);
    component.removeAllProperties('x-apple-structured-location');
    component.addProperty(buildStructuredLocationProperty(component, structuredLocation));
  }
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
    readonly recurrenceRule?: string;
    readonly description?: string | null;
    readonly location?: string | null;
    readonly structuredLocation?: StructuredLocationInput | null;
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
  if (fields.recurrenceRule !== undefined) {
    vevent.addPropertyWithValue('rrule', parseRecurrenceRule(fields.recurrenceRule, startTime));
  }

  applyOptionalStringProp(vevent, 'description', fields.description);
  applyLocationProperties(vevent, fields.location, fields.structuredLocation);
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
  applyEventUpdate(targetComp, fields);
  return serializeVCalendarComponent(vcalendar);
}

function applyEventUpdate(targetComp: ICAL.Component, fields: EditableEventFields): void {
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
      nextStart = existingEvent.startDate;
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
      nextEnd = existingEvent.endDate;
    }

    assertStartBeforeEnd(nextStart, nextEnd);
    targetComp.removeAllProperties('duration');
    setTimeProperty(targetComp, 'dtstart', nextStart);
    setTimeProperty(targetComp, 'dtend', nextEnd);
  }

  applyOptionalStringProp(targetComp, 'description', fields.description);
  applyLocationProperties(targetComp, fields.location, fields.structuredLocation);
  applyOptionalStringProp(targetComp, 'url', fields.url);

  setTimeProperty(targetComp, 'dtstamp', ICAL.Time.fromJSDate(new Date(), true));

  const currentSeq = Number(targetComp.getFirstPropertyValue('sequence') ?? 0);
  const nextSeq = Number.isFinite(currentSeq) ? currentSeq + 1 : 1;
  targetComp.updatePropertyWithValue('sequence', nextSeq);
}

function parseRecurrenceRule(value: string, start: ICAL.Time): ICAL.Recur {
  const parts = new Map<string, string>();
  const invalid = (): CalDAVError =>
    new CalDAVError('validation_error', 'recurrenceRule must be a valid RFC 5545 RRULE compatible with start');
  const ruleValue = value.trim().toUpperCase();
  if (/\s/.test(ruleValue)) {
    throw invalid();
  }
  for (const part of ruleValue.split(';')) {
    const match =
      /^(FREQ|UNTIL|COUNT|INTERVAL|BYSECOND|BYMINUTE|BYHOUR|BYDAY|BYMONTHDAY|BYYEARDAY|BYWEEKNO|BYMONTH|BYSETPOS|WKST)=([A-Z0-9,+-]+)$/.exec(
        part,
      );
    if (match === null || parts.has(match[1])) {
      throw invalid();
    }
    parts.set(match[1], match[2]);
  }

  const freq = parts.get('FREQ');
  if (freq === undefined || !/^(SECONDLY|MINUTELY|HOURLY|DAILY|WEEKLY|MONTHLY|YEARLY)$/.test(freq)) {
    throw invalid();
  }

  const bounds = {
    BYSECOND: [0, 60],
    BYMINUTE: [0, 59],
    BYHOUR: [0, 23],
    BYMONTHDAY: [-31, 31],
    BYYEARDAY: [-366, 366],
    BYWEEKNO: [-53, 53],
    BYMONTH: [1, 12],
    BYSETPOS: [-366, 366],
  } as const;
  for (const [key, [min, max]] of Object.entries(bounds)) {
    const values = parts.get(key);
    if (
      values !== undefined &&
      !values.split(',').every((item) => {
        const number = Number(item);
        return /^[+-]?\d+$/.test(item) && number >= min && number <= max && (min >= 0 || number !== 0);
      })
    ) {
      throw invalid();
    }
  }

  for (const key of ['COUNT', 'INTERVAL']) {
    const number = parts.get(key);
    if (number !== undefined && (!/^\d+$/.test(number) || Number(number) < 1 || Number(number) > 2_147_483_647)) {
      throw invalid();
    }
  }

  const weekdays = '(?:MO|TU|WE|TH|FR|SA|SU)';
  const byDayPattern = new RegExp(`^(?:[+-]?(?:[1-9]|[1-4][0-9]|5[0-3]))?${weekdays}$`);
  const byDay = parts.get('BYDAY')?.split(',') ?? [];
  const weekStart = parts.get('WKST');
  if (
    byDay.some(
      (day) => !byDayPattern.test(day) || (day.length > 2 && ((freq !== 'MONTHLY' && freq !== 'YEARLY') || parts.has('BYWEEKNO'))),
    ) ||
    (weekStart !== undefined && !new RegExp(`^${weekdays}$`).test(weekStart)) ||
    (start.isDate &&
      (['SECONDLY', 'MINUTELY', 'HOURLY'].includes(freq) || ['BYSECOND', 'BYMINUTE', 'BYHOUR'].some((key) => parts.has(key)))) ||
    (freq === 'WEEKLY' && parts.has('BYMONTHDAY')) ||
    (['DAILY', 'WEEKLY', 'MONTHLY'].includes(freq) && parts.has('BYYEARDAY')) ||
    (freq !== 'YEARLY' && parts.has('BYWEEKNO')) ||
    (parts.has('BYSETPOS') &&
      !Object.keys(bounds)
        .concat('BYDAY')
        .some((key) => key !== 'BYSETPOS' && parts.has(key)))
  ) {
    throw invalid();
  }

  const until = parts.get('UNTIL');
  if (until !== undefined && (parts.has('COUNT') || !(start.isDate ? /^\d{8}$/ : /^\d{8}T\d{6}Z$/).test(until))) {
    throw invalid();
  }
  try {
    const rule = ICAL.Recur.fromString(ruleValue);
    if (until !== undefined && (rule.until === null || rule.until.toICALString() !== until || rule.until.compare(start) < 0)) {
      throw invalid();
    }
    return rule;
  } catch {
    throw invalid();
  }
}

/**
 * Creates or edits a detached occurrence, or excludes it with EXDATE on the master.
 */
export function mutateOccurrenceIcs(
  existingIcs: string,
  recurrenceId: string,
  fields?: EditableEventFields,
): {icsText: string; recurrenceId: string} {
  const vcalendar = parseVCalendarComponent(existingIcs, 'Failed to parse existing iCalendar payload');
  const components = vcalendar.getAllSubcomponents('vevent');
  const master = components.find((component) => !component.hasProperty('recurrence-id'));
  if (master === undefined || !new ICAL.Event(master).isRecurring()) {
    throw new CalDAVError('validation_error', 'recurrenceId requires a recurring event');
  }

  const event = new ICAL.Event(master);
  if (!event.startDate.isDate) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.0{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(recurrenceId)) {
      throw new CalDAVError('validation_error', 'recurrenceId must be an ISO 8601 date-time with a time zone and whole-second precision');
    }
    parseInputIcalTime(recurrenceId.slice(0, 10), true, 'recurrenceId');
  }
  const requested = parseInputIcalTime(recurrenceId, Boolean(event.startDate.isDate), 'recurrenceId');
  const normalized = formatIcalTime(requested);
  const existing = components.find((component) => {
    const id = component.getFirstPropertyValue('recurrence-id');
    return id instanceof ICAL.Time && component.getFirstPropertyValue('uid') === event.uid && formatIcalTime(id) === normalized;
  });

  if (existing !== undefined && new ICAL.Event(existing).modifiesFuture()) {
    throw new CalDAVError('validation_error', 'A RANGE exception cannot be changed as a single occurrence');
  }

  const originalTime = existing?.getFirstPropertyValue('recurrence-id');
  const occurrence = originalTime instanceof ICAL.Time ? originalTime : findOccurrence(event, requested);

  if (fields === undefined) {
    if (existing !== undefined) {
      vcalendar.removeSubcomponent(existing);
    }
    if (
      !master
        .getAllProperties('exdate')
        .some((prop) => prop.getValues().some((value) => value instanceof ICAL.Time && formatIcalTime(value) === normalized))
    ) {
      addTimeProperty(master, 'exdate', occurrence);
    }
  } else {
    let exception = existing;
    if (exception === undefined) {
      const details = event.getOccurrenceDetails(occurrence);
      const source = details.item.component.toJSON() as JcalComponent;
      exception = new ICAL.Component(JSON.parse(JSON.stringify(source)) as JcalComponent);
      for (const name of ['rrule', 'rdate', 'exdate', 'exrule', 'recurrence-id', 'duration']) {
        exception.removeAllProperties(name);
      }
      addTimeProperty(exception, 'recurrence-id', occurrence);
      setTimeProperty(exception, 'dtstart', details.startDate);
      setTimeProperty(exception, 'dtend', details.endDate);
      vcalendar.addSubcomponent(exception);
    }
    applyEventUpdate(exception, fields);
  }

  return {icsText: serializeVCalendarComponent(vcalendar), recurrenceId: normalized};
}

function findOccurrence(event: ICAL.Event, requested: ICAL.Time): ICAL.Time {
  const iterator = event.iterator();
  const target = timeToInstantMs(requested);
  for (let step = 0; step < MAX_RECURRENCE_STEPS; step += 1) {
    const next = iterator.next();
    if (next == null || timeToInstantMs(next) > target) {
      break;
    }
    if (timeToInstantMs(next) === target) {
      return next;
    }
  }
  throw new CalDAVError('not_found', 'recurrenceId does not identify an active occurrence within the expansion limit', 404);
}
