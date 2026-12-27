import { EventEmitter } from "node:events";

/** In-process fan-out to each user's open browser tabs. With several server instances, swap this for LISTEN/NOTIFY. */
export type UserEvent = { type: "cart" } | { type: "order"; order: unknown };
const bus = new EventEmitter().setMaxListeners(0);

export const publish = (userId: string, event: UserEvent) => void bus.emit(userId, event);
export function subscribe(userId: string, fn: (e: UserEvent) => void): () => void {
  bus.on(userId, fn);
  return () => void bus.off(userId, fn);
}
