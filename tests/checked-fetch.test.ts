import { afterEach, describe, expect, test } from "bun:test";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import zlib from "node:zlib";
import { createCheckedFetch } from "../src/net/checked-fetch.ts";
import type { LookupEntry } from "../src/net/ssrf.ts";
import { createTestTlsBundle } from "./tls-fixture.ts";

async function catchError(promise: Promise<unknown>): Promise<Error & { notSent?: boolean }> {
  try {
    await promise;
  } catch (err) {
    return err as Error & { notSent?: boolean };
  }
  throw new Error("Expected promise to reject");
}

function expectNotSent(err: Error & { notSent?: boolean }) {
  expect(Object.hasOwn(err, "notSent")).toBe(true);
  expect(err.notSent).toBe(true);
}

function expectMayHaveSent(err: Error & { notSent?: boolean }) {
  expect(Object.hasOwn(err, "notSent")).toBe(false);
}

const servers: Array<http.Server | https.Server | net.Server> = [];
const tlsBundle = createTestTlsBundle();

async function listen(server: http.Server | https.Server | net.Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function listenOn(host: string, server: http.Server | https.Server | net.Server, port = 0): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.removeListener("error", onError);
      resolve();
    });
  });
  return (server.address() as AddressInfo).port;
}

async function hasIpv6Loopback(): Promise<boolean> {
  const probe = net.createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(0, "::1", () => resolve());
    });
  } catch {
    return false;
  }
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return true;
}

const ipv6Loopback = await hasIpv6Loopback();

async function startServer(handler: http.RequestListener): Promise<{ server: http.Server; port: number; url: string }> {
  const server = http.createServer(handler);
  const port = await listen(server);
  return { server, port, url: `http://127.0.0.1:${port}` };
}

async function startHttpsServer(cert: string, priv: string, handler: http.RequestListener): Promise<{ server: https.Server; port: number }> {
  const server = https.createServer({ cert, key: priv }, handler);
  const port = await listen(server);
  return { server, port };
}

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("createCheckedFetch URL and SSRF checks", () => {
  test("refuses plain HTTP when allowLoopback is false or host is not loopback", async () => {
    const noLoop = createCheckedFetch({ allowLoopback: false });
    const e1 = await catchError(noLoop("http://localhost:8080/secret?k=1"));
    expect(e1.message).toContain("localhost");
    expect(e1.message).not.toContain("/secret");
    expect(e1.message).not.toContain("k=1");
    expectNotSent(e1);

    const e2 = await catchError(noLoop("http://127.0.0.1:8080/"));
    expect(e2.message).toContain("127.0.0.1");
    expectNotSent(e2);

    const e3 = await catchError(noLoop("http://[::1]:8080/"));
    expect(e3.message).toContain("[::1]");
    expectNotSent(e3);

    const withLoop = createCheckedFetch({ allowLoopback: true });
    const e4 = await catchError(withLoop("http://example.com/path?q=2"));
    expect(e4.message).toContain("example.com");
    expect(e4.message).not.toContain("path");
    expect(e4.message).not.toContain("q=2");
    expectNotSent(e4);

    const e5 = await catchError(withLoop("http://127.0.0.2/"));
    expect(e5.message).toContain("127.0.0.2");
    expectNotSent(e5);
  });

  test("refuses non-http(s) schemes and URL credentials without leaking them", async () => {
    const fn = createCheckedFetch({ allowLoopback: true });
    const eBad = await catchError(fn("not a url"));
    expect(eBad.message).toBe("Invalid URL.");
    expectNotSent(eBad);
    expect((await catchError(fn("file:///etc/passwd"))).message).toMatch(/HTTPS/i);
    expect((await catchError(fn("ftp://files.example/a"))).message).toContain("files.example");

    const fakeUser = ["adm", "in"].join("");
    const fakePass = ["pa", "ss99"].join("");
    const credErr = await catchError(fn(`https://${fakeUser}:${fakePass}@api.example/v1?x=1`));
    expect(credErr.message).toContain("api.example");
    expect(credErr.message).not.toContain(fakeUser);
    expect(credErr.message).not.toContain(fakePass);
    expect(credErr.message).not.toContain("/v1");
    expectNotSent(credErr);
  });

  test("refuses private, mixed public/private, and empty DNS answers", async () => {
    const fnPrivate = createCheckedFetch({
      allowLoopback: false,
      lookup: async () => [{ address: "10.0.0.5", family: 4 }],
    });
    const privErr = await catchError(fnPrivate("https://priv.example/a?b=c"));
    expect(privErr.message).toBe("Blocked address for priv.example.");
    expectNotSent(privErr);

    const fnLoop = createCheckedFetch({
      allowLoopback: false,
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    const loopErr = await catchError(fnLoop("https://loop.example/"));
    expect(loopErr.message).toBe("Blocked address for loop.example.");
    expectNotSent(loopErr);

    const fnMixed = createCheckedFetch({
      allowLoopback: false,
      lookup: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ],
    });
    const mixErr = await catchError(fnMixed("https://mixed.example/"));
    expect(mixErr.message).toBe("Blocked address for mixed.example.");
    expectNotSent(mixErr);

    const fnEmpty = createCheckedFetch({
      allowLoopback: false,
      lookup: async () => [],
    });
    const emptyErr = await catchError(fnEmpty("https://empty.example/"));
    expect(emptyErr.message).toBe("Could not resolve empty.example.");
    expectNotSent(emptyErr);
  });

  test("with allowLoopback, localhost only allows loopback and other hosts stay public-only", async () => {
    let seenHost = "";
    const { port } = await startServer((req, res) => {
      seenHost = req.headers.host ?? "";
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("local-ok");
    });

    const fnGood = createCheckedFetch({
      allowLoopback: true,
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    const res = await fnGood(`http://localhost:${port}/ping`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("local-ok");
    expect(seenHost).toBe(`localhost:${port}`);

    const fnLocalToPublic = createCheckedFetch({
      allowLoopback: true,
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    });
    expect((await catchError(fnLocalToPublic(`http://localhost:${port}/ping`))).message).toBe("Blocked address for localhost.");

    const fnLocalMixed = createCheckedFetch({
      allowLoopback: true,
      lookup: async () => [
        { address: "127.0.0.1", family: 4 },
        { address: "169.254.169.254", family: 4 },
      ],
    });
    expect((await catchError(fnLocalMixed(`http://localhost:${port}/ping`))).message).toBe("Blocked address for localhost.");

    const fnOtherToLoop = createCheckedFetch({
      allowLoopback: true,
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    expect((await catchError(fnOtherToLoop("https://other.example/"))).message).toBe("Blocked address for other.example.");
  });

  test("pins the first DNS answer so a second answer cannot change where it connects", async () => {
    let calls = 0;
    let hits = 0;
    const { port } = await startServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("pinned");
    });

    const lookup = async (): Promise<readonly LookupEntry[]> => {
      calls += 1;
      if (calls === 1) return [{ address: "127.0.0.1", family: 4 }];
      return [{ address: "169.254.169.254", family: 4 }];
    };

    const fn = createCheckedFetch({ allowLoopback: true, lookup });
    const res = await fn(`http://localhost:${port}/rebind`);
    expect(await res.text()).toBe("pinned");
    expect(calls).toBe(1);
    expect(hits).toBe(1);
  });

  test("blocks NAT64, 6to4, IPv4-compatible, NAT64 local-use, and Teredo answers", async () => {
    const blockedV6 = [
      "64:ff9b::127.0.0.1",
      "64:ff9b::169.254.169.254",
      "64:ff9b:1::1",
      "2002:7f00:0001::1",
      "2002:a9fe:a9fe::",
      "::127.0.0.1",
      "2001::1",
    ];
    for (const ip of blockedV6) {
      const fn = createCheckedFetch({
        allowLoopback: false,
        lookup: async () => [{ address: ip, family: 6 }],
      });
      const err = await catchError(fn("https://v6.example/"));
      expect(err.message).toBe("Blocked address for v6.example.");
    }
  });

  test("blocks IPv4-translated, site-local, and documentation answers before connecting", async () => {
    for (const ip of ["::ffff:0:169.254.169.254", "fec0::1", "192.0.2.1", "198.51.100.1", "203.0.113.1"]) {
      const fn = createCheckedFetch({
        allowLoopback: false,
        lookup: async () => [{ address: ip, family: ip.includes(":") ? 6 : 4 }],
      });
      const err = await catchError(fn("https://blocked.example/"));
      expect(err.message).toBe("Blocked address for blocked.example.");
      expectNotSent(err);
    }
  });
});

describe("createCheckedFetch HTTP behavior", () => {
  test("returns 302 without following it, and throws when redirect is error", async () => {
    let targetHits = 0;
    const { url } = await startServer((req, res) => {
      if (req.url === "/start") {
        res.writeHead(302, { Location: "/target", "X-Note": "kept" });
        res.end("moving");
        return;
      }
      targetHits += 1;
      res.writeHead(200);
      res.end("target");
    });

    const fn = createCheckedFetch({ allowLoopback: true });
    for (const redirect of [undefined, "follow", "manual"] as const) {
      const res = await fn(`${url}/start`, redirect ? { redirect } : undefined);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/target");
      expect(res.headers.get("x-note")).toBe("kept");
      expect(await res.text()).toBe("moving");
    }
    expect(targetHits).toBe(0);

    const err = await catchError(fn(`${url}/start`, { redirect: "error" }));
    expect(err.message).toBe("Redirect refused for 127.0.0.1.");
    expectMayHaveSent(err);
    expect(targetHits).toBe(0);
  });

  test("sends string, URLSearchParams, and Uint8Array bodies, sets accept-encoding identity, and keeps multi headers", async () => {
    const received: Array<{ method: string; body: string; contentType: string; acceptEncoding: string }> = [];
    const { url } = await startServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        received.push({
          method: req.method ?? "",
          body: Buffer.concat(chunks).toString("utf8"),
          contentType: String(req.headers["content-type"] ?? ""),
          acceptEncoding: String(req.headers["accept-encoding"] ?? ""),
        });
        res.setHeader("Set-Cookie", ["a=1; Path=/", "b=2; HttpOnly"]);
        res.setHeader("X-Multi", ["one", "two"]);
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("ok");
      });
    });

    const fn = createCheckedFetch({ allowLoopback: true });
    const r1 = await fn(`${url}/s`, { method: "POST", headers: { "Accept-Encoding": "gzip" }, body: "hello" });
    expect(r1.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; HttpOnly"]);
    expect(r1.headers.get("x-multi")).toBe("one, two");
    expect(await r1.text()).toBe("ok");

    const r2 = await fn(`${url}/f`, { method: "POST", body: new URLSearchParams({ a: "1", b: "two" }) });
    await r2.text();

    const r3 = await fn(`${url}/u`, { method: "POST", body: new TextEncoder().encode("bytes") });
    await r3.text();

    const r4 = await fn(`${url}/d`, { method: "DELETE" });
    await r4.text();

    expect(received[0]).toEqual({ method: "POST", body: "hello", contentType: "", acceptEncoding: "identity" });
    expect(received[1]).toEqual({
      method: "POST",
      body: "a=1&b=two",
      contentType: "application/x-www-form-urlencoded;charset=UTF-8",
      acceptEncoding: "identity",
    });
    expect(received[2]).toEqual({ method: "POST", body: "bytes", contentType: "", acceptEncoding: "identity" });
    expect(received[3]).toEqual({ method: "DELETE", body: "", contentType: "", acceptEncoding: "identity" });
  });

  test("returns null body and destroys the socket for 204, 205, 304, and HEAD", async () => {
    let closedCount = 0;
    const expectedSockets: Array<Promise<void>> = [];
    const { url } = await startServer((req, res) => {
      expectedSockets.push(
        new Promise<void>((resolve) => {
          req.socket.on("close", () => {
            closedCount += 1;
            resolve();
          });
        }),
      );
      if (req.method === "HEAD") {
        res.writeHead(200, { "content-length": "999999" });
        res.flushHeaders();
        return;
      }
      const code = Number(req.url?.slice(1));
      res.writeHead(code);
      res.flushHeaders();
    });

    const fn = createCheckedFetch({ allowLoopback: true });
    for (const status of [204, 205, 304]) {
      const res = await fn(`${url}/${status}`, { redirect: "error" });
      expect(res.status).toBe(status);
      expect(res.body).toBeNull();
    }
    const headRes = await fn(`${url}/head`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.body).toBeNull();

    await Promise.race([
      Promise.all(expectedSockets),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("null-body socket did not close")), 2_000)),
    ]);
    expect(closedCount).toBe(4);
  });

  test("decodes gzip, deflate, and br responses", async () => {
    const text = "compressed-hello-world-".repeat(20);
    const { url } = await startServer((req, res) => {
      const enc = req.url?.slice(1) ?? "";
      const payload =
        enc === "gzip"
          ? zlib.gzipSync(text)
          : enc === "deflate"
            ? zlib.deflateSync(text)
            : zlib.brotliCompressSync(text);
      res.writeHead(200, { "content-encoding": enc, "content-type": "text/plain" });
      res.end(payload);
    });

    const fn = createCheckedFetch({ allowLoopback: true });
    for (const enc of ["gzip", "deflate", "br"]) {
      const res = await fn(`${url}/${enc}`);
      expect(res.headers.get("content-encoding")).toBeNull();
      expect(await res.text()).toBe(text);
    }
  });

  test("refuses responses with more than two content encodings", async () => {
    const text = "small-payload";
    const payload = zlib.gzipSync(zlib.gzipSync(zlib.gzipSync(text)));
    const { url } = await startServer((_req, res) => {
      res.writeHead(200, {
        "content-encoding": "gzip, gzip, gzip",
        "content-type": "text/plain",
        "content-length": String(payload.byteLength),
      });
      res.end(payload);
    });
    const fn = createCheckedFetch({ allowLoopback: true });
    const started = Date.now();
    const err = await catchError(fn(`${url}/triple`));
    expect(err.message).toBe("The response uses too many content encodings.");
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("ignores identity and empty content-encoding entries and allows two real encodings", async () => {
    const text = "two-layers-ok";
    const nested = zlib.deflateSync(zlib.gzipSync(text));
    const { url } = await startServer((req, res) => {
      const mode = req.url?.slice(1);
      if (mode === "two") {
        res.writeHead(200, { "content-encoding": "identity, gzip, , identity, deflate", "content-type": "text/plain" });
        res.end(nested);
        return;
      }
      res.writeHead(200, { "content-encoding": "identity, identity, identity, , identity", "content-type": "text/plain" });
      res.end(text);
    });
    const fn = createCheckedFetch({ allowLoopback: true });
    const two = await fn(`${url}/two`);
    expect(await two.text()).toBe(text);
    const plain = await fn(`${url}/plain`);
    expect(await plain.text()).toBe(text);
  });

  test("streams SSE chunks as they arrive before the response ends", async () => {
    let releaseSecond: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });

    const { url } = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write("data: first\n\n");
      void secondGate.then(() => {
        res.write("data: second\n\n");
        res.end();
      });
    });

    const fn = createCheckedFetch({ allowLoopback: true });
    const res = await fn(`${url}/events`);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    const chunk1 = await reader.read();
    expect(chunk1.done).toBe(false);
    expect(decoder.decode(chunk1.value)).toBe("data: first\n\n");

    releaseSecond!();
    const chunk2 = await reader.read();
    expect(chunk2.done).toBe(false);
    expect(decoder.decode(chunk2.value)).toBe("data: second\n\n");

    const done = await reader.read();
    expect(done.done).toBe(true);
  });

  test("aborting mid-stream rejects with AbortError and closes the server socket", async () => {
    let socketClosed: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      socketClosed = resolve;
    });

    const { url } = await startServer((req, res) => {
      req.socket.on("close", () => socketClosed());
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: open\n\n");
    });

    const controller = new AbortController();
    const fn = createCheckedFetch({ allowLoopback: true });
    const res = await fn(`${url}/stream`, { signal: controller.signal });
    const reader = res.body!.getReader();

    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("data: open\n\n");

    const nextPromise = reader.read();
    controller.abort();
    const err = await catchError(nextPromise);
    expect(err.name).toBe("AbortError");
    expectMayHaveSent(err);

    await Promise.race([
      closedPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("server socket did not close")), 2_000)),
    ]);
  });

  test("cancelling a stream closes the server socket", async () => {
    let socketClosed: () => void;
    const closedPromise = new Promise<void>((resolve) => {
      socketClosed = resolve;
    });

    const { url } = await startServer((req, res) => {
      req.socket.on("close", () => socketClosed());
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: open\n\n");
    });

    const fn = createCheckedFetch({ allowLoopback: true });
    const res = await fn(`${url}/cancel`);
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();

    await Promise.race([
      closedPromise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("server socket did not close")), 2_000)),
    ]);
  });

  test("rejects response headers larger than 64 KB", async () => {
    const { url } = await startServer((_req, res) => {
      res.writeHead(200, { "X-Big": "a".repeat(70 * 1024) });
      res.end("nope");
    });

    const fn = createCheckedFetch({ allowLoopback: true });
    const err = await catchError(fn(`${url}/big-headers`));
    expect(err.message).toBe("Response headers from 127.0.0.1 exceeded 64 KB.");
    expectMayHaveSent(err);
  });

  test("connect timeout stops DNS and TLS handshake with notSent, but allows slow responses after connect", async () => {
    const fnSlowDns = createCheckedFetch({
      allowLoopback: false,
      timeouts: { connectMs: 60 },
      lookup: async () => new Promise(() => {}),
    });
    const dnsErr = await catchError(fnSlowDns("https://slow.example/a?b=c"));
    expect(dnsErr.message).toBe("Connection to slow.example timed out.");
    expectNotSent(dnsErr);

    const stalledSockets: net.Socket[] = [];
    const stalledTls = net.createServer((socket) => {
      stalledSockets.push(socket);
    });
    const stalledPort = await listen(stalledTls);
    const fnStalledTls = createCheckedFetch({
      allowLoopback: true,
      timeouts: { connectMs: 80 },
      ca: tlsBundle.caCert,
      lookup: async () => [{ address: "127.0.0.1", family: 4 }],
    });
    const tlsErr = await catchError(fnStalledTls(`https://localhost:${stalledPort}/hang`));
    for (const s of stalledSockets) s.destroy();
    expect(tlsErr.message).toBe("Connection to localhost timed out.");
    expectNotSent(tlsErr);

    const { url } = await startServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      }, 180);
    });
    const fnSlowAnswer = createCheckedFetch({
      allowLoopback: true,
      timeouts: { connectMs: 60 },
    });
    const res = await fnSlowAnswer(`${url}/slow-tool`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  test("marks connect refused as notSent and slow-header abort as possibly sent", async () => {
    const temp = http.createServer();
    const deadPort = await listen(temp);
    await new Promise<void>((resolve) => temp.close(() => resolve()));
    servers.pop();

    const fn = createCheckedFetch({ allowLoopback: true });
    const refusedErr = await catchError(fn(`http://127.0.0.1:${deadPort}/`));
    expect(refusedErr.message).toBe("Connection to 127.0.0.1 failed.");
    expectNotSent(refusedErr);

    const { url } = await startServer(() => {
      // Hold connection open after TCP connect without answering.
    });
    const ac = new AbortController();
    const hangPromise = fn(`${url}/hang`, { signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    const abortErr = await catchError(hangPromise);
    expect(abortErr.name).toBe("AbortError");
    expectMayHaveSent(abortErr);
  });

  test("aborting during DNS lookup rejects with AbortError and notSent", async () => {
    const dnsAbort = new AbortController();
    const fnSlowDns = createCheckedFetch({
      allowLoopback: false,
      lookup: async () => new Promise(() => {}),
    });
    const dnsPromise = fnSlowDns("https://slow-dns.example/", { signal: dnsAbort.signal });
    setTimeout(() => dnsAbort.abort(), 20);
    const err = await catchError(dnsPromise);
    expect(err.name).toBe("AbortError");
    expectNotSent(err);
  });

  test("verifies TLS certificates against the original hostname, not the resolved IP", async () => {
    const lookup = async (): Promise<readonly LookupEntry[]> => [{ address: "127.0.0.1", family: 4 }];
    const fn = createCheckedFetch({ allowLoopback: true, lookup, ca: tlsBundle.caCert });

    const good = await startHttpsServer(tlsBundle.localhostCert, tlsBundle.localhostPriv, (req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(req.headers.host ?? "");
    });
    const okRes = await fn(`https://localhost:${good.port}/ok`);
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe(`localhost:${good.port}`);

    const wrongName = await startHttpsServer(tlsBundle.otherNameCert, tlsBundle.otherNamePriv, (_req, res) => {
      res.writeHead(200);
      res.end("nope");
    });
    const wrongErr = await catchError(fn(`https://localhost:${wrongName.port}/`));
    expect(wrongErr.message).toBe("Secure connection to localhost failed.");
    expectNotSent(wrongErr);

    const ipOnly = await startHttpsServer(tlsBundle.ipOnlyCert, tlsBundle.ipOnlyPriv, (_req, res) => {
      res.writeHead(200);
      res.end("nope");
    });
    const ipErr = await catchError(fn(`https://localhost:${ipOnly.port}/`));
    expect(ipErr.message).toBe("Secure connection to localhost failed.");
    expectNotSent(ipErr);

    const selfSigned = await startHttpsServer(tlsBundle.selfSignedCert, tlsBundle.selfSignedPriv, (_req, res) => {
      res.writeHead(200);
      res.end("nope");
    });
    const selfErr = await catchError(fn(`https://localhost:${selfSigned.port}/`));
    expect(selfErr.message).toBe("Secure connection to localhost failed.");
    expectNotSent(selfErr);
  });

  test("applies backpressure until consumer reads the stream", async () => {
    const chunk = Buffer.alloc(64 * 1024, "x");
    const totalChunks = 32;
    let sentChunks = 0;

    const { url } = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      const pump = () => {
        while (sentChunks < totalChunks) {
          sentChunks += 1;
          if (!res.write(chunk)) {
            res.once("drain", pump);
            return;
          }
        }
        res.end();
      };
      pump();
    });

    const fn = createCheckedFetch({ allowLoopback: true });
    const res = await fn(`${url}/big`);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(sentChunks).toBeLessThan(totalChunks);

    const reader = res.body!.getReader();
    let totalBytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
    }
    expect(totalBytes).toBe(totalChunks * chunk.byteLength);
  });

  test("fails cleanly on truncated gzip stream instead of hanging", async () => {
    const compressed = zlib.gzipSync("hello ".repeat(100));
    const { url } = await startServer((_req, res) => {
      res.writeHead(200, {
        "content-encoding": "gzip",
        "content-length": String(compressed.byteLength),
      });
      res.write(compressed.subarray(0, 12));
      res.destroy();
    });

    const fn = createCheckedFetch({ allowLoopback: true });
    const res = await fn(`${url}/trunc-gz`);
    const err = await catchError(res.text());
    expect(err.message).toMatch(/127\.0\.0\.1/);
    expectMayHaveSent(err);
  });
});

describe("createCheckedFetch address family fallback", () => {
  test("falls back to IPv4 when the first IPv6 address refuses and delivers the POST once", async () => {
    let hits = 0;
    let lookupCalls = 0;
    const bodies: string[] = [];
    const { port } = await startServer((req, res) => {
      hits += 1;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        bodies.push(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("fallback-ok");
      });
    });
    const lookup = async (): Promise<readonly LookupEntry[]> => {
      lookupCalls += 1;
      return [
        { address: "::1", family: 6 },
        { address: "127.0.0.1", family: 4 },
      ];
    };
    const fn = createCheckedFetch({ allowLoopback: true, lookup });
    const res = await fn(`http://localhost:${port}/submit`, { method: "POST", body: "body-once" });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("fallback-ok");
    expect(lookupCalls).toBe(1);
    expect(hits).toBe(1);
    expect(bodies).toEqual(["body-once"]);
  });

  test.if(ipv6Loopback)("falls back to IPv6 when the IPv4 address refuses", async () => {
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("v6-ok");
    });
    const port = await listenOn("::1", server);
    const fn = createCheckedFetch({
      allowLoopback: true,
      lookup: async () => [
        { address: "127.0.0.1", family: 4 },
        { address: "::1", family: 6 },
      ],
    });
    const res = await fn(`http://localhost:${port}/v6`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("v6-ok");
    expect(hits).toBe(1);
  });

  test("falls back to IPv4 over https when the first address refuses", async () => {
    let hits = 0;
    const { port } = await startHttpsServer(tlsBundle.localhostCert, tlsBundle.localhostPriv, (_req, res) => {
      hits += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("tls-fallback");
    });
    const fn = createCheckedFetch({
      allowLoopback: true,
      ca: tlsBundle.caCert,
      lookup: async () => [
        { address: "::1", family: 6 },
        { address: "127.0.0.1", family: 4 },
      ],
    });
    const res = await fn(`https://localhost:${port}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("tls-fallback");
    expect(hits).toBe(1);
  });

  test.if(ipv6Loopback)("does not try the other family after TCP connects but TLS fails", async () => {
    let secondConnections = 0;
    let secondRequests = 0;
    const wrong = https.createServer({ cert: tlsBundle.otherNameCert, key: tlsBundle.otherNamePriv }, (_req, res) => {
      res.end("should not");
    });
    const port = await listenOn("127.0.0.1", wrong);
    const good = https.createServer({ cert: tlsBundle.localhostCert, key: tlsBundle.localhostPriv }, (_req, res) => {
      secondRequests += 1;
      res.end("good");
    });
    good.on("connection", () => {
      secondConnections += 1;
    });
    await listenOn("::1", good, port);
    const fn = createCheckedFetch({
      allowLoopback: true,
      ca: tlsBundle.caCert,
      lookup: async () => [
        { address: "127.0.0.1", family: 4 },
        { address: "::1", family: 6 },
      ],
    });
    const err = await catchError(fn(`https://localhost:${port}/`));
    expect(err.message).toBe("Secure connection to localhost failed.");
    expectNotSent(err);
    expect(secondConnections).toBe(0);
    expect(secondRequests).toBe(0);
  });

  test.if(ipv6Loopback)("does not try the other family when the first accepts TCP and closes without answering", async () => {
    let firstConnections = 0;
    let secondConnections = 0;
    const first = net.createServer((socket) => {
      firstConnections += 1;
      socket.once("data", () => socket.destroy());
    });
    const port = await listenOn("127.0.0.1", first);
    const second = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end("should not");
    });
    second.on("connection", () => {
      secondConnections += 1;
    });
    await listenOn("::1", second, port);
    const fn = createCheckedFetch({
      allowLoopback: true,
      lookup: async () => [
        { address: "127.0.0.1", family: 4 },
        { address: "::1", family: 6 },
      ],
    });
    const err = await catchError(fn(`http://localhost:${port}/`));
    expect(err.message).toBe("Connection to localhost failed.");
    expect(firstConnections).toBe(1);
    expect(secondConnections).toBe(0);
  });

  test("does not connect to either family when already aborted", async () => {
    let connections = 0;
    let lookupCalls = 0;
    const server = http.createServer((_req, res) => {
      res.end("should not");
    });
    server.on("connection", () => {
      connections += 1;
    });
    const port = await listenOn("127.0.0.1", server);
    const controller = new AbortController();
    controller.abort();
    const fn = createCheckedFetch({
      allowLoopback: true,
      lookup: async () => {
        lookupCalls += 1;
        return [
          { address: "127.0.0.1", family: 4 },
          { address: "::1", family: 6 },
        ];
      },
    });
    const err = await catchError(fn(`http://localhost:${port}/`, { signal: controller.signal }));
    expect(err.name).toBe("AbortError");
    expectNotSent(err);
    expect(lookupCalls).toBe(0);
    expect(connections).toBe(0);
  });

  test.if(ipv6Loopback)("aborting during the first attempt does not connect to the second family", async () => {
    let firstHit!: () => void;
    const hit = new Promise<void>((resolve) => {
      firstHit = resolve;
    });
    const held: http.ServerResponse[] = [];
    const first = http.createServer((_req, res) => {
      held.push(res);
      firstHit();
    });
    const port = await listenOn("127.0.0.1", first);
    let secondConnections = 0;
    const second = http.createServer((_req, res) => {
      res.end("should not");
    });
    second.on("connection", () => {
      secondConnections += 1;
    });
    await listenOn("::1", second, port);
    const controller = new AbortController();
    const fn = createCheckedFetch({
      allowLoopback: true,
      lookup: async () => [
        { address: "127.0.0.1", family: 4 },
        { address: "::1", family: 6 },
      ],
    });
    const pending = fn(`http://localhost:${port}/`, { signal: controller.signal });
    await Promise.race([
      hit,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("first attempt did not reach the server")), 2_000)),
    ]);
    controller.abort();
    const err = await catchError(pending);
    for (const res of held) res.destroy();
    expect(err.name).toBe("AbortError");
    expectMayHaveSent(err);
    expect(secondConnections).toBe(0);
  });

  test("reports a not-sent error when both families refuse", async () => {
    const temp = http.createServer();
    const deadPort = await listenOn("127.0.0.1", temp);
    await new Promise<void>((resolve) => temp.close(() => resolve()));
    servers.pop();
    const fn = createCheckedFetch({
      allowLoopback: true,
      lookup: async () => [
        { address: "::1", family: 6 },
        { address: "127.0.0.1", family: 4 },
      ],
    });
    const err = await catchError(fn(`http://localhost:${deadPort}/`));
    expect(err.message).toBe("Connection to localhost failed.");
    expectNotSent(err);
  });

  test("refuses before any connection when a later address is blocked", async () => {
    let hits = 0;
    const { port } = await startServer((_req, res) => {
      hits += 1;
      res.end("should not");
    });
    for (const blocked of [
      { address: "fc00::1", family: 6 as const },
      { address: "93.184.216.34", family: 4 as const },
    ]) {
      const fn = createCheckedFetch({
        allowLoopback: true,
        lookup: async () => [{ address: "127.0.0.1", family: 4 }, blocked],
      });
      const err = await catchError(fn(`http://localhost:${port}/`));
      expect(err.message).toBe("Blocked address for localhost.");
      expectNotSent(err);
      expect(hits).toBe(0);
    }
  });
});
