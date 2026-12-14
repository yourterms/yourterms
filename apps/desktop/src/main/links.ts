/**
 * Whether a link from the window may open in the system browser: only http and https. Other
 * schemes (file:, javascript:, custom app handlers) could run or open something on the machine.
 */
export function isWebLink(url: string): boolean {
  const protocol = URL.parse(url)?.protocol;
  return protocol === "http:" || protocol === "https:";
}
