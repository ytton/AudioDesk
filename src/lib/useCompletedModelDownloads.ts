import { useSyncExternalStore } from "react";
import { queue } from "./queue";

const subscribe = (notify: () => void) => queue.subscribe(notify);
const snapshot = () => queue.list()
  .filter(task => task.kind === "download" && task.status === "completed")
  .map(task => task.id).join(",");

// A page can remain open while a background download finishes. Refresh its
// installed-model list on completion rather than on every progress event.
export function useCompletedModelDownloads() {
  return useSyncExternalStore(subscribe, snapshot);
}
