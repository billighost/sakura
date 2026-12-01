"use client";
import {useState, useSyncExternalStore} from "react";

let recoveryVersion = 0;
const listeners = new Set<() => void>();
const recover = () => { recoveryVersion++; for (const listener of listeners) listener(); };
const message = (event: MessageEvent) => { if (event.data?.type === "sakura-artwork-ready") recover(); };
const snapshot = () => recoveryVersion;
const serverSnapshot = () => 0;
const noSubscription = () => () => {};
function subscribe(listener: () => void) {
  if (!listeners.size) {
    window.addEventListener("online", recover);
    navigator.serviceWorker?.addEventListener("controllerchange", recover);
    navigator.serviceWorker?.addEventListener("message", message);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      window.removeEventListener("online", recover);
      navigator.serviceWorker?.removeEventListener("controllerchange", recover);
      navigator.serviceWorker?.removeEventListener("message", message);
    }
  };
}

/** A temporary miss must not leave a mounted cover permanently on its fallback. */
export function useArtworkFailure(source: string | null | undefined): [boolean, () => void] {
  const [failure, setFailure] = useState<{source: string | null | undefined; version: number} | null>(null);
  const version = useSyncExternalStore(failure?.source === source ? subscribe : noSubscription, snapshot, serverSnapshot);
  return [Boolean(failure && failure.source === source && failure.version === version), () => setFailure({source, version})];
}
