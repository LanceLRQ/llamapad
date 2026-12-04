/** Next's request URL can contain its internal listen address. Host carries the public port. */
export function panelRequestOrigin(req: Request): string | null {
  const request = new URL(req.url);
  const host = req.headers.get("host") ?? request.host;
  if (!/^(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:.]+\])(?::[0-9]+)?$/.test(host)) return null;
  const forwarded = req.headers.get("x-forwarded-proto")?.split(",", 1)[0].trim();
  const protocol = forwarded === "https" || forwarded === "http" ? `${forwarded}:` : request.protocol;
  if (protocol !== "https:" && protocol !== "http:") return null;
  const address = `${protocol}//${host}`;
  return URL.canParse(address) ? new URL(address).origin : null;
}
