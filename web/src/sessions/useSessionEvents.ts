import { useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import type { EventRow } from "../types.js";

type View = "agent" | "judge" | "intercepts" | "operator";
export function useSessionEvents(
  id: string,
  view: View,
  enabled: boolean,
  active: boolean,
) {
  const [events, setEvents] = useState<EventRow[]>([]);
  const [more, setMore] = useState(false);
  const [error, setError] = useState("");
  const loadRef = useRef<(through?: number) => Promise<void>>(async () => {});
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    let cursor = 0;
    let task: Promise<void> | undefined;
    let refreshRequested = false;
    async function page() {
      try {
        setError("");
        let morePages: boolean;
        do {
          refreshRequested = false;
          const rows = await api<EventRow[]>(
            `/sessions/${id}/events?after=${cursor}&view=${view}`,
            { signal: abort.signal },
          );
          if (abort.signal.aborted) return;
          const next = rows.at(-1)?.sequence ?? cursor;
          morePages = rows.length === 100 && next > cursor;
          if (next > cursor) {
            cursor = next;
            setEvents((previous) => [...previous, ...rows]);
          }
          setMore(morePages);
        } while (morePages || refreshRequested);
      } catch (e) {
        if (!abort.signal.aborted) setError(String(e));
      } finally {
        task = undefined;
      }
    }
    const load = () => {
      if (task) {
        refreshRequested = true;
        return task;
      }
      task = page();
      return task;
    };
    loadRef.current = load;
    setEvents([]);
    setMore(false);
    return () => {
      abort.abort();
      loadRef.current = async () => {};
    };
  }, [id, view, enabled]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Navigation replaces the loader before this effect starts polling.
  useEffect(() => {
    if (!enabled) return;
    // Read once on completion to collect events written between polls.
    void loadRef.current();
    if (!active) return;
    const timer = setInterval(() => {
      void loadRef.current();
    }, 2000);
    return () => clearInterval(timer);
  }, [id, view, active, enabled]);
  return {
    events,
    error,
    more,
    load: (through?: number) => loadRef.current(through),
  };
}
