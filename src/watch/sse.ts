import type { ServerResponse } from "node:http";

export function beginSse(response: ServerResponse): void {
  response.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
  });
  response.socket?.setNoDelay(true);
  writeSseComment(response, "open");
}

export function sendWatchSse(response: ServerResponse, event: string, data: unknown): void {
  if (response.writableEnded) return;
  response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const flushable = response as ServerResponse & { flush?: () => void };
  flushable.flush?.();
}

function writeSseComment(response: ServerResponse, text: string): void {
  if (response.writableEnded) return;
  response.write(`: ${text}\n\n`);
}