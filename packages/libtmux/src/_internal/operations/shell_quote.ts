/** Quote one value for a POSIX shell. */
export function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

/** Quote one value for `fish`, escaping backslashes and embedded single quotes. */
export function fishQuote(value: string): string {
  return "'" + value.replaceAll("\\", "\\\\").replaceAll("'", "\\'") + "'";
}
