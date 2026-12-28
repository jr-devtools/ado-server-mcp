import { describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { bypassProxy, postJson, proxyFor } from "../src/http-post.js";

describe("NO_PROXY matching", () => {
  const u = (s: string) => new URL(s);
  it("matches hosts, suffixes, ports and *", () => {
    expect(bypassProxy(u("https://a.example.com/x"), "example.com")).toBe(false);
    expect(bypassProxy(u("https://a.example.com/x"), ".example.com")).toBe(true);
    expect(bypassProxy(u("https://a.example.com/x"), "*.example.com")).toBe(true);
    expect(bypassProxy(u("https://example.com/x"), "example.com")).toBe(true);
    expect(bypassProxy(u("https://example.com:8443/x"), "example.com:443")).toBe(false);
    expect(bypassProxy(u("https://example.com/x"), "example.com:443")).toBe(true);
    expect(bypassProxy(u("https://x.test/"), "a.test, *")).toBe(true);
    expect(bypassProxy(u("https://x.test/"), undefined)).toBe(false);
  });
  it("picks the proxy by scheme and respects NO_PROXY", () => {
    const env = { HTTPS_PROXY: "proxy.local:3128", no_proxy: "internal.test" };
    expect(proxyFor(u("https://api.test/"), env)?.hostname).toBe("proxy.local");
    expect(proxyFor(u("http://api.test/"), env)).toBeUndefined();
    expect(proxyFor(u("https://internal.test/"), env)).toBeUndefined();
  });
});

describe("postJson", () => {
  it("posts directly without a proxy and via an http proxy", async () => {
    const seen: string[] = [];
    const api = http.createServer((req, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        seen.push(`${req.headers.host}${req.url} ${b}`);
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    const port = (api.address() as AddressInfo).port;
    const target = `http://127.0.0.1:${port}/v1/x`;
    const direct = await postJson(target, '{"a":1}', { env: {} });
    expect(direct).toEqual({ status: 200, body: '{"ok":true}' });

    let proxied = 0;
    const proxy = http.createServer((req, res) => {
      proxied++;
      const fwd = http.request(req.url!, { method: req.method, headers: req.headers }, (r) => {
        res.writeHead(r.statusCode!, r.headers);
        r.pipe(res);
      });
      req.pipe(fwd);
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const pp = (proxy.address() as AddressInfo).port;
    const via = await postJson(target, '{"a":2}', { env: { HTTP_PROXY: `http://127.0.0.1:${pp}` } });
    expect(via.status).toBe(200);
    expect(proxied).toBe(1);
    const bypass = await postJson(target, '{"a":3}', { env: { HTTP_PROXY: `http://127.0.0.1:${pp}`, NO_PROXY: "127.0.0.1" } });
    expect(bypass.status).toBe(200);
    expect(proxied).toBe(1);
    expect(seen).toHaveLength(3);
    api.close();
    proxy.close();
  });
});
