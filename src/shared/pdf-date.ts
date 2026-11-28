/**
 * Parses PDF date strings: D:YYYYMMDDHHmmSSOHH'mm' where everything after the
 * year is optional. Returns an ISO-8601 string, or null when unparseable.
 */
const PDF_DATE = /^D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?(?:(Z)|([+-])(\d{2})(?:'?(\d{2})'?)?)?/;

export function parsePdfDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const match = PDF_DATE.exec(value.trim());
  if (!match) return null;
  const [, y, mo, d, h, mi, s, z, sign, oh, om] = match;
  const year = Number(y);
  const month = Number(mo ?? '01');
  const day = Number(d ?? '01');
  const hour = Number(h ?? '00');
  const minute = Number(mi ?? '00');
  const second = Number(s ?? '00');
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  let offsetMinutes = 0;
  if (!z && sign) {
    offsetMinutes = (Number(oh) * 60 + Number(om ?? '00')) * (sign === '-' ? -1 : 1);
  }
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second) - offsetMinutes * 60_000;
  const date = new Date(utcMs);
  if (Number.isNaN(date.getTime())) return null;
  // Reject day overflow such as Feb 30 (Date.UTC would roll over silently).
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCMonth() !== month - 1) return null;
  return date.toISOString();
}
