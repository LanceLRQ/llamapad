/** A snapshot is sent when the event stream connects or reconnects. */
export function isShellUpdateFrame(raw: string): boolean {
  try {
    const event = JSON.parse(raw) as { type?: unknown; kind?: unknown } | null;
    return event?.type === "snapshot" || (event?.type === "event" && typeof event.kind === "string"
      && (event.kind.startsWith("shell.") || event.kind.startsWith("agent.")));
  } catch {
    return false;
  }
}
