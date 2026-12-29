"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * The clip and export files of the workspace, as object URLs by id, fetched as the monitor asks for
 * them. `fetch` must keep its identity: the request callback is made once.
 */
export function useCreateMedia(fetch: (id: string) => void) {
  const [media, setMedia] = useState<Record<string, string>>({});
  const urls = useRef(new Map<string, string>());
  const requested = useRef(new Set<string>());

  useEffect(
    () => () => {
      for (const url of urls.current.values()) URL.revokeObjectURL(url);
    },
    [],
  );

  /** Ask for a file; asking again while it is on its way does nothing. */
  const request = useCallback((id: string) => {
    if (requested.current.has(id)) return;
    requested.current.add(id);
    fetch(id);
  }, [fetch]);

  const add = useCallback((id: string, blob: Blob) => {
    if (urls.current.has(id)) return;
    const url = URL.createObjectURL(blob);
    urls.current.set(id, url);
    setMedia((current) => ({ ...current, [id]: url }));
  }, []);

  /** After a refusal, a file that has not come may be asked for again. */
  const forget = useCallback(() => {
    for (const id of requested.current) if (!urls.current.has(id)) requested.current.delete(id);
  }, []);

  return { media, request, add, forget };
}
