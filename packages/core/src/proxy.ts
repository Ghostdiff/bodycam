import http from "node:http";
import net from "node:net";

export interface Proxy {
  url: string;
  close(): Promise<void>;
}

/**
 * A local HTTP proxy that only records which hosts are contacted. HTTPS goes through
 * CONNECT and stays encrypted end to end; plain HTTP requests are forwarded as they are.
 */
export async function startProxy(onHost: (host: string) => void): Promise<Proxy> {
  const sockets = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    let target: URL;
    try {
      target = new URL(req.url ?? "");
    } catch {
      res.writeHead(400).end("bodycam proxy: absolute URL expected\n");
      return;
    }
    onHost(`${target.hostname}:${target.port || 80}`);
    const upstream = http.request(
      {
        host: target.hostname,
        port: target.port || 80,
        method: req.method,
        path: `${target.pathname}${target.search}`,
        headers: req.headers,
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.rawHeaders);
        up.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });

  server.on("connect", (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    const [host = "", port = "443"] = splitHostPort(req.url ?? "");
    onHost(`${host}:${port}`);
    const upstream = net.connect(Number(port), host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    sockets.add(upstream);
    sockets.add(client);
    const done = () => {
      upstream.destroy();
      client.destroy();
      sockets.delete(upstream);
      sockets.delete(client);
    };
    upstream.on("error", () => {
      if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      done();
    });
    client.on("error", done);
    upstream.on("close", done);
    client.on("close", done);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve) => {
        for (const s of sockets) s.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function splitHostPort(value: string): [string, string] {
  const bracket = value.match(/^\[([^\]]+)\]:(\d+)$/);
  if (bracket?.[1] && bracket[2]) return [bracket[1], bracket[2]];
  const i = value.lastIndexOf(":");
  return i === -1 ? [value, "443"] : [value.slice(0, i), value.slice(i + 1)];
}
