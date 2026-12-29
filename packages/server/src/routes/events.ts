import { type RequestContext, sendJson } from './request.ts';
export async function eventsRoute({
  req,
  res,
  url,
  pathname,
  method,
  store,
  streams,
}: RequestContext): Promise<void | false> {
  // Fetch SSE stream with cursor replay (Section 11)
  const roomEventsMatch = /^\/v1\/rooms\/([^/]+)\/events$/.exec(pathname);
  if (roomEventsMatch && method === 'GET') {
    const roomId = decodeURIComponent(roomEventsMatch[1]);
    const after = url.searchParams.get('after') ?? req.headers['last-event-id'] ?? '0';
    let cursor =
      after === 'latest'
        ? Number(store.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM events').get()?.seq)
        : Number(after);
    if (!Number.isSafeInteger(cursor) || cursor < 0) {
      sendJson(res, 400, { error: '无效事件游标' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });

    res.flushHeaders();
    // The SQLite log is authoritative, including events committed by stdio MCP processes.
    streams.add(res);
    const scope = roomId === 'all' ? null : roomId;
    let blocked = false;
    const bounds = store.db.prepare(
      'SELECT (SELECT MIN(seq) FROM events) AS oldest, (SELECT MAX(seq) FROM events) AS newest',
    );
    const pump = () => {
      if (blocked || res.destroyed || res.writableEnded) return;
      let batch = store.listEvents(scope, cursor, 100);
      // Read the bounds after the page: a worker may trim the log concurrently.
      // A missing prefix, stale Last-Event-ID or restored database needs a
      // fresh snapshot. Do not present the retained tail as a complete replay.
      const { oldest, newest } = bounds.get()!;
      if (cursor < Number(oldest) - 1 || cursor > Number(newest)) {
        batch = [
          {
            seq: Number(newest),
            roomId: null,
            eventType: 'stream.reset',
            payload: {},
            createdAt: new Date().toISOString(),
          },
        ];
      }
      for (const ev of batch) {
        cursor = ev.seq;
        if (!res.write(`id: ${ev.seq}\nevent: ${ev.eventType}\ndata: ${JSON.stringify(ev)}\n\n`)) {
          blocked = true;
          res.once('drain', () => {
            blocked = false;
            pump();
          });
          return;
        }
      }
      if (batch.length === 100) setImmediate(pump);
    };
    let queued = false;
    const unsubscribe = store.onEvent((event) => {
      if (queued || blocked || (scope && event.roomId && scope !== event.roomId)) return;
      queued = true;
      setImmediate(() => {
        queued = false;
        pump();
      });
    });
    // Fallback for external writers. Local transactions notify immediately.
    const poll = setInterval(pump, 5000);
    const ping = setInterval(() => {
      if (!blocked) res.write(': ping\n\n');
    }, 20_000);
    res.on('close', () => {
      unsubscribe();
      streams.delete(res);
      clearInterval(poll);
      clearInterval(ping);
    });
    pump();
    return;
  }

  return false;
}
