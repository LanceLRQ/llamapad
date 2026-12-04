"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { subscribeStream } from "@/lib/shared-event-source";
import { isShellUpdateFrame } from "@/lib/shell-events";

export function useShellRefresh<T>(initial: T, load: (signal: AbortSignal) => Promise<T | null>, intervalMs?: number) {
  const [data, setData] = useState(initial);
  const current = useRef<AbortController | null>(null);

  const refresh = useCallback(() => {
    current.current?.abort();
    const request = new AbortController();
    current.current = request;
    void load(request.signal).then((value) => {
      if (!request.signal.aborted && value !== null) setData(value);
    }).catch(() => {
      // Retain the last snapshot until the next event or reconnect.
    });
  }, [load]);

  useEffect(() => {
    const unsubscribe = subscribeStream("/api/v1/events/stream", {
      onData: (raw) => { if (isShellUpdateFrame(raw)) refresh(); },
    });
    refresh();
    const timer = intervalMs === undefined ? undefined : setInterval(refresh, intervalMs);
    return () => {
      unsubscribe();
      current.current?.abort();
      if (timer !== undefined) clearInterval(timer);
    };
  }, [refresh, intervalMs]);

  return { data, setData, refresh };
}
