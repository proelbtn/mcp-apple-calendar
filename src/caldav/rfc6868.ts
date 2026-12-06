const MAX_LINE_OCTETS = 75;
const IDENTIFIER_REGEX = /^[A-Za-z0-9-]+$/;
const ALWAYS_QUOTED_URI_PARAMS = new Set(['ALTREP', 'DELEGATED-FROM', 'DELEGATED-TO', 'DIR', 'MEMBER', 'SENT-BY']);

/**
 * Error thrown when an iCalendar content line or parameter violates RFC 5545 / RFC 6868 syntax.
 */
export class Rfc6868ParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Rfc6868ParseError';
  }
}

/**
 * Decoded value of an iCalendar property parameter (single string or multi-valued array).
 */
export type IcsParameterValue = string | readonly string[];

/**
 * Deserialized representation of a single iCalendar / vCard content line (RFC 5545 + RFC 6868).
 */
export interface IcsContentLine {
  readonly group?: string;
  readonly name: string;
  readonly parameters: Readonly<Record<string, IcsParameterValue>>;
  readonly value: string;
}

/**
 * Options controlling content-line serialization.
 */
export interface SerializeContentLineOptions {
  readonly fold?: boolean;
  readonly lineEnding?: string;
}

/**
 * Deserializes a single parameter value encoded according to RFC 6868 Section 3.
 *
 * Mapping rules (single left-to-right pass):
 * - `^n` (U+005E U+006E) -> `\n` (U+000A)
 * - `^^` (U+005E U+005E) -> `^` (U+005E)
 * - `^'` (U+005E U+0027) -> `"` (U+0022)
 * - `^` followed by any other character (or at end of string) -> left verbatim
 */
export function deserializeRfc6868(encoded: string): string {
  if (!encoded.includes('^')) {
    return encoded;
  }

  let out = '';
  let i = 0;
  while (i < encoded.length) {
    const ch = encoded[i];
    if (ch === '^' && i + 1 < encoded.length) {
      const next = encoded[i + 1];
      if (next === 'n') {
        out += '\n';
        i += 2;
        continue;
      }
      if (next === '^') {
        out += '^';
        i += 2;
        continue;
      }
      if (next === "'") {
        out += '"';
        i += 2;
        continue;
      }
      // RFC 6868 Section 3: leave both '^' and the unrecognized character in place.
      out += '^';
      out += next;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Serializes a raw parameter value string according to RFC 6868 Section 3.
 *
 * Mapping rules (single left-to-right pass):
 * - `\r\n`, `\n`, or `\r` -> `^n`
 * - `^` -> `^^`
 * - `"` -> `^'`
 */
export function serializeRfc6868(raw: string): string {
  let out = '';
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '\r') {
      out += '^n';
      i += raw[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    if (ch === '\n') {
      out += '^n';
      i += 1;
      continue;
    }
    if (ch === '^') {
      out += '^^';
      i += 1;
      continue;
    }
    if (ch === '"') {
      out += "^'";
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }

  return out;
}

function utf8CodePointByteLength(codePoint: number): number {
  if (codePoint < 0x80) {
    return 1;
  }
  if (codePoint < 0x800) {
    return 2;
  }
  if (codePoint < 0x10000) {
    return 3;
  }
  return 4;
}

/**
 * Unfolds multi-line iCalendar text per RFC 5545 Section 3.1 (`CRLF WSP` / `LF WSP`)
 * and returns non-empty logical content lines.
 */
export function unfoldIcsLines(icsText: string): readonly string[] {
  const unfolded = icsText.replace(/\r\n[ \t]|\n[ \t]/g, '');
  return unfolded.split(/\r\n|\n|\r/).filter((line) => line.length > 0);
}

/**
 * Folds a single logical content line to at most 75 UTF-8 octets per physical line
 * per RFC 5545 Section 3.1 (accounting for the leading continuation space octet),
 * without splitting multi-byte UTF-8 code points.
 */
export function foldIcsLine(line: string, lineEnding = '\r\n'): string {
  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;

  for (const ch of line) {
    const codePoint = ch.codePointAt(0) ?? 0;
    const chBytes = utf8CodePointByteLength(codePoint);
    if (currentBytes + chBytes > MAX_LINE_OCTETS && current.length > 0) {
      chunks.push(current);
      current = ` ${ch}`;
      currentBytes = 1 + chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks.length <= 1 ? line : chunks.join(lineEnding);
}

function parsePropertyHeader(header: string): {readonly group?: string; readonly name: string} {
  const dotIndex = header.indexOf('.');
  if (dotIndex === -1) {
    if (!IDENTIFIER_REGEX.test(header)) {
      throw new Rfc6868ParseError(`Invalid property name "${header}"`);
    }
    return {name: header.toUpperCase()};
  }

  const group = header.slice(0, dotIndex);
  const name = header.slice(dotIndex + 1);
  if (!IDENTIFIER_REGEX.test(group) || !IDENTIFIER_REGEX.test(name)) {
    throw new Rfc6868ParseError(`Invalid grouped property name "${header}"`);
  }
  return {
    group: group.toUpperCase(),
    name: name.toUpperCase(),
  };
}

function appendParameterValues(target: Record<string, IcsParameterValue>, paramName: string, items: readonly string[]): void {
  const existing = target[paramName];
  if (existing === undefined) {
    target[paramName] = items.length === 1 ? items[0] : items;
    return;
  }
  const merged = typeof existing === 'string' ? [existing, ...items] : [...existing, ...items];
  target[paramName] = merged;
}

function assertNoControlChars(value: string, context: string): void {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09) || code === 0x7f) {
      throw new Rfc6868ParseError(`Control character U+${code.toString(16).padStart(4, '0')} is not allowed in ${context}`);
    }
  }
}

/**
 * Deserializes a single (optionally folded) iCalendar / vCard content line into its
 * property name, RFC 6868-decoded parameters, and raw property value string.
 */
export function deserializeContentLine(rawLine: string): IcsContentLine {
  const line = rawLine.includes('\n') ? rawLine.replace(/\r\n[ \t]|\n[ \t]/g, '') : rawLine;
  if (line.includes('\r') || line.includes('\n')) {
    throw new Rfc6868ParseError('Content line contains unescaped line break');
  }

  let cursor = 0;
  while (cursor < line.length && line[cursor] !== ';' && line[cursor] !== ':') {
    cursor += 1;
  }
  if (cursor === line.length) {
    throw new Rfc6868ParseError('Content line is missing ":" value delimiter');
  }

  const {group, name} = parsePropertyHeader(line.slice(0, cursor));
  const parameters: Record<string, IcsParameterValue> = {};

  if (line[cursor] === ':') {
    return {
      ...(group !== undefined ? {group} : {}),
      name,
      parameters,
      value: line.slice(cursor + 1),
    };
  }

  // Advance past initial ';' into parameter list.
  cursor += 1;

  while (cursor < line.length) {
    const eqIndex = line.indexOf('=', cursor);
    if (eqIndex === -1) {
      throw new Rfc6868ParseError(`Parameter in "${name}" is missing "="`);
    }

    const rawParamName = line.slice(cursor, eqIndex);
    if (!IDENTIFIER_REGEX.test(rawParamName)) {
      throw new Rfc6868ParseError(`Invalid parameter name "${rawParamName}" in "${name}"`);
    }
    const paramName = rawParamName.toUpperCase();
    cursor = eqIndex + 1;

    const items: string[] = [];
    while (true) {
      if (cursor < line.length && line[cursor] === '"') {
        const valueStart = cursor + 1;
        const closeQuote = line.indexOf('"', valueStart);
        if (closeQuote === -1) {
          throw new Rfc6868ParseError(`Unterminated quoted value for parameter "${paramName}"`);
        }
        const rawSlice = line.slice(valueStart, closeQuote);
        assertNoControlChars(rawSlice, `quoted parameter "${paramName}"`);
        items.push(deserializeRfc6868(rawSlice));
        cursor = closeQuote + 1;

        if (cursor >= line.length || (line[cursor] !== ',' && line[cursor] !== ';' && line[cursor] !== ':')) {
          throw new Rfc6868ParseError(`Expected ",", ";", or ":" after quoted parameter "${paramName}"`);
        }
      } else {
        const valueStart = cursor;
        while (cursor < line.length && line[cursor] !== ',' && line[cursor] !== ';' && line[cursor] !== ':' && line[cursor] !== '"') {
          cursor += 1;
        }
        if (cursor >= line.length) {
          throw new Rfc6868ParseError(`Missing ":" delimiter after parameter "${paramName}"`);
        }
        if (line[cursor] === '"') {
          throw new Rfc6868ParseError(`Unexpected double quote in unquoted parameter "${paramName}"`);
        }
        const rawSlice = line.slice(valueStart, cursor);
        assertNoControlChars(rawSlice, `parameter "${paramName}"`);
        items.push(deserializeRfc6868(rawSlice));
      }

      if (line[cursor] === ',') {
        cursor += 1;
        continue;
      }
      break;
    }

    appendParameterValues(parameters, paramName, items);

    if (line[cursor] === ';') {
      cursor += 1;
      if (cursor >= line.length) {
        throw new Rfc6868ParseError(`Unexpected end of line after ";" in "${name}"`);
      }
      continue;
    }

    if (line[cursor] === ':') {
      return {
        ...(group !== undefined ? {group} : {}),
        name,
        parameters,
        value: line.slice(cursor + 1),
      };
    }
  }

  throw new Rfc6868ParseError(`Missing ":" delimiter in "${name}"`);
}

function shouldQuoteEncodedParamItem(paramName: string, encodedItem: string, isMultiValue: boolean): boolean {
  if (ALWAYS_QUOTED_URI_PARAMS.has(paramName)) {
    return true;
  }
  if (isMultiValue && encodedItem === '') {
    return true;
  }
  return encodedItem.includes(';') || encodedItem.includes(':') || encodedItem.includes(',') || encodedItem.includes('^');
}

/**
 * Serializes a parameter value (single or multi-valued) using RFC 6868 encoding and
 * RFC 5545 Section 3.2 quoting rules.
 */
export function serializeParameter(paramName: string, paramValue: IcsParameterValue): string {
  const normalizedName = paramName.toUpperCase();
  if (!IDENTIFIER_REGEX.test(normalizedName)) {
    throw new Rfc6868ParseError(`Invalid parameter name "${paramName}"`);
  }

  const items = typeof paramValue === 'string' ? [paramValue] : paramValue;
  const isMultiValue = items.length > 1;
  const formatted = items.map((item) => {
    const encoded = serializeRfc6868(item);
    assertNoControlChars(encoded, `parameter "${normalizedName}"`);
    return shouldQuoteEncodedParamItem(normalizedName, encoded, isMultiValue) ? `"${encoded}"` : encoded;
  });

  return `${normalizedName}=${formatted.join(',')}`;
}

/**
 * Serializes an `IcsContentLine` into an RFC 5545 + RFC 6868 compliant content line,
 * folding to 75 UTF-8 octets per physical line by default.
 */
export function serializeContentLine(line: IcsContentLine, options?: SerializeContentLineOptions): string {
  const normalizedName = line.name.toUpperCase();
  if (!IDENTIFIER_REGEX.test(normalizedName)) {
    throw new Rfc6868ParseError(`Invalid property name "${line.name}"`);
  }

  let prefix = normalizedName;
  if (line.group !== undefined) {
    const normalizedGroup = line.group.toUpperCase();
    if (!IDENTIFIER_REGEX.test(normalizedGroup)) {
      throw new Rfc6868ParseError(`Invalid property group "${line.group}"`);
    }
    prefix = `${normalizedGroup}.${normalizedName}`;
  }

  const paramSegments: string[] = [];
  for (const [rawParamName, paramValue] of Object.entries(line.parameters)) {
    if (Array.isArray(paramValue) && paramValue.length === 0) {
      continue;
    }
    paramSegments.push(serializeParameter(rawParamName, paramValue));
  }

  const paramSection = paramSegments.length > 0 ? `;${paramSegments.join(';')}` : '';
  const unfolded = `${prefix}${paramSection}:${line.value}`;
  const shouldFold = options?.fold ?? true;
  const lineEnding = options?.lineEnding ?? '\r\n';

  return shouldFold ? foldIcsLine(unfolded, lineEnding) : unfolded;
}
