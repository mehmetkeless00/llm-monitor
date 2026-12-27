import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type Sent = { id: string; type: string; body: Record<string, any> };
type Reply = { status?: number; headers?: Record<string, string>; body?: unknown } | "hang" | "reset" | undefined;

/** A stand-in for the real server, on a free local port. */
export async function fakeServer(reply: (call: number, events: Sent[]) => Reply = () => undefined) {
  const requests: { events: Sent[]; bytes: number; headers: IncomingMessage["headers"]; url: string; at: number }[] = [];
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const events = body.length ? (JSON.parse(body.toString()) as { events: Sent[] }).events : [];
    const answer = reply(requests.length, events);
    requests.push({ events, bytes: body.length, headers: request.headers, url: request.url!, at: Date.now() });
    if (answer === "hang") return;
    if (answer === "reset") return void request.socket.destroy();
    response.writeHead(answer?.status ?? 200, { "content-type": "application/json", ...answer?.headers });
    response.end(JSON.stringify(answer?.body ?? { accepted: events.length, duplicates: 0, rejected: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    requests,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** Every event received, with updates merged the way the real server does it. */
    merged(): Record<string, Record<string, any>> {
      const seen = new Set<string>();
      const rows: Record<string, Record<string, any>> = {};
      for (const { id, type, body } of requests.flatMap(({ events }) => events)) {
        if (seen.has(id)) continue;
        seen.add(id);
        const row = (rows[`${type}:${body.name ?? body.id}`] ??= Object.values(rows).find((known) => known.id === body.id) ?? {});
        const metadata = { ...row.metadata, ...body.metadata };
        const status = body.status === "running" && row.status ? row.status : (body.status ?? row.status);
        Object.assign(row, body, { status }, Object.keys(metadata).length ? { metadata } : {});
      }
      return rows;
    },
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}
