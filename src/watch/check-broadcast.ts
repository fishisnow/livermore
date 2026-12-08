import { EventEmitter } from "node:events";
import type { WatchProgressEvent } from "./progress.js";

type Channel = {
  history: WatchProgressEvent[];
  emitter: EventEmitter;
};

const channels = new Map<string, Channel>();

export function openWatchCheckChannel(watchId: string): void {
  if (!channels.has(watchId)) {
    channels.set(watchId, { history: [], emitter: new EventEmitter() });
  }
}

export function closeWatchCheckChannel(watchId: string): void {
  const channel = channels.get(watchId);
  if (!channel) return;
  channel.emitter.emit("close");
  channels.delete(watchId);
}

export function emitWatchCheckProgress(watchId: string, event: WatchProgressEvent): void {
  let channel = channels.get(watchId);
  if (!channel) {
    channel = { history: [], emitter: new EventEmitter() };
    channels.set(watchId, channel);
  }
  channel.history.push(event);
  if (channel.history.length > 400) channel.history.shift();
  channel.emitter.emit("progress", event);
}

export function subscribeWatchCheckProgress(
  watchId: string,
  onEvent: (event: WatchProgressEvent) => void,
): { unsubscribe: () => void; history: WatchProgressEvent[] } {
  const channel = channels.get(watchId);
  if (!channel) {
    return { unsubscribe: () => {}, history: [] };
  }
  const handler = (event: WatchProgressEvent) => onEvent(event);
  channel.emitter.on("progress", handler);
  return {
    unsubscribe: () => channel.emitter.off("progress", handler),
    history: channel.history.slice(),
  };
}

export function waitWatchCheckChannelClose(watchId: string): Promise<void> {
  const channel = channels.get(watchId);
  if (!channel) return Promise.resolve();
  return new Promise((resolve) => {
    channel.emitter.once("close", resolve);
  });
}

export function hasWatchCheckChannel(watchId: string): boolean {
  return channels.has(watchId);
}