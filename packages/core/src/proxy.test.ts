import http from "node:http";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startProxy } from "./proxy.js";

let target: http.Server;
let port = 0;
beforeAll(async () => {
  target = http.createServer((_req, res) => res.end("hello"));
  await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
  port = (target.address() as net.AddressInfo).port;
});
afterAll(() => target.close());

describe("startProxy", () => {
  test("records the host of plain HTTP requests and forwards them", async () => {
    const hosts: string[] = [];
    const proxy = await startProxy((h) => hosts.push(h));
    const { port: proxyPort } = new URL(proxy.url);
    const body = await new Promise<string>((resolve, reject) => {
      http
        .get(
          { host: "127.0.0.1", port: Number(proxyPort), path: `http://127.0.0.1:${port}/x` },
          (res) => {
            let text = "";
            res.on("data", (d) => (text += d));
            res.on("end", () => resolve(text));
          },
        )
        .on("error", reject);
    });
    await proxy.close();
    expect(body).toBe("hello");
    expect(hosts).toEqual([`127.0.0.1:${port}`]);
  });

  test("records the host of CONNECT tunnels and passes bytes through", async () => {
    const hosts: string[] = [];
    const proxy = await startProxy((h) => hosts.push(h));
    const { port: proxyPort } = new URL(proxy.url);
    const reply = await new Promise<string>((resolve, reject) => {
      const s = net.connect(Number(proxyPort), "127.0.0.1", () => {
        s.write(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
      });
      let text = "";
      let tunneled = false;
      s.on("data", (d) => {
        text += d;
        if (!tunneled && text.includes("\r\n\r\n")) {
          tunneled = true;
          text = "";
          s.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
        }
      });
      s.on("end", () => resolve(text));
      s.on("error", reject);
    });
    await proxy.close();
    expect(reply).toContain("hello");
    expect(hosts).toEqual([`127.0.0.1:${port}`]);
  });
});
