import { describe, expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { defaultRequest, isBlockedIp, isLoopbackIp, safeFetch, validateFetchUrl, type FetchTarget, type LookupEntry, type RawFetchResponse } from "../src/net/ssrf.ts";

describe("isBlockedIp", () => {
  test("blocks private, loopback, link-local, CGNAT, zero, multicast, and reserved IPv4 addresses", () => {
    const blocked = [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "10.255.255.254",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.0.0.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.19.255.254",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
    ];
    for (const ip of blocked) {
      expect(isBlockedIp(ip)).toBe(true);
    }
  });

  test("allows public IPv4 addresses", () => {
    const allowed = ["93.184.216.34", "1.1.1.1", "8.8.8.8", "100.128.0.1", "172.32.0.1", "198.20.0.1"];
    for (const ip of allowed) {
      expect(isBlockedIp(ip)).toBe(false);
    }
  });

  test("blocks special and IPv4-mapped blocked IPv6 addresses", () => {
    const blocked = [
      "::",
      "::1",
      "fc00::1",
      "fd00::1",
      "fe80::1",
      "ff02::1",
      "100::1",
      "2001:db8::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:7f00:1",
      "0:0:0:0:0:ffff:7f00:1",
      "0000:0000:0000:0000:0000:ffff:a9fe:a9fe",
    ];
    for (const ip of blocked) {
      expect(isBlockedIp(ip)).toBe(true);
    }
  });

  test("blocks NAT64, 6to4, IPv4-compatible, NAT64 local-use, and Teredo IPv6 forms", () => {
    const blocked = [
      "::127.0.0.1",
      "::10.0.0.1",
      "::169.254.169.254",
      "::7f00:1",
      "64:ff9b::127.0.0.1",
      "64:ff9b::169.254.169.254",
      "64:ff9b::192.168.1.1",
      "64:ff9b::7f00:1",
      "64:ff9b:1::1",
      "64:ff9b:1::93.184.216.34",
      "64:ff9b:1:abcd::1",
      "2002:7f00:0001::1",
      "2002:0a00:0001::1",
      "2002:a9fe:a9fe::",
      "2002:c0a8:0101::1",
      "2001::1",
      "2001:0000:4136:e378:8000:63bf:3fff:fdd2",
    ];
    for (const ip of blocked) {
      expect(isBlockedIp(ip)).toBe(true);
    }

    const allowed = [
      "::93.184.216.34",
      "64:ff9b::93.184.216.34",
      "64:ff9b::5db8:d822",
      "2002:5db8:d822::1",
      "2001:4860:4860::8888",
    ];
    for (const ip of allowed) {
      expect(isBlockedIp(ip)).toBe(false);
    }
  });

  test("identifies loopback IPv4, IPv6, and IPv4-mapped loopback addresses", () => {
    for (const ip of ["127.0.0.1", "127.0.0.2", "127.255.255.254", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "::ffff:7f00:1"]) {
      expect(isLoopbackIp(ip)).toBe(true);
    }
    for (const ip of ["0.0.0.0", "::", "10.0.0.1", "169.254.169.254", "93.184.216.34", "::ffff:93.184.216.34", "::127.0.0.1", "not-an-ip", ""]) {
      expect(isLoopbackIp(ip)).toBe(false);
    }
  });

  test("allows public IPv6 and IPv4-mapped public IPv6 addresses", () => {
    expect(isBlockedIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
    expect(isBlockedIp("::ffff:93.184.216.34")).toBe(false);
    expect(isBlockedIp("::ffff:5db8:d822")).toBe(false);
  });

  test("blocks IPv4-translated, deprecated site-local, and documentation ranges", () => {
    const blocked = [
      "::ffff:0:169.254.169.254",
      "::ffff:0:127.0.0.1",
      "::ffff:0:10.0.0.1",
      "::ffff:0:192.168.1.1",
      "fec0::1",
      "fec0:ffff::1",
      "192.0.2.1",
      "192.0.2.254",
      "198.51.100.1",
      "203.0.113.1",
    ];
    for (const ip of blocked) {
      expect(isBlockedIp(ip)).toBe(true);
    }
    const allowed = [
      "::ffff:0:93.184.216.34",
      "192.0.1.1",
      "198.51.99.1",
      "203.0.112.1",
      "198.52.100.1",
    ];
    for (const ip of allowed) {
      expect(isBlockedIp(ip)).toBe(false);
    }
  });

  test("blocks special-purpose ranges for 6to4 relay, documentation, benchmarking, and ORCHID", () => {
    const blocked = [
      "192.88.99.0",
      "192.88.99.1",
      "192.88.99.254",
      "3fff::1",
      "3fff:0fff:ffff:ffff:ffff:ffff:ffff:ffff",
      "2001:2::1",
      "2001:2:0:ffff:ffff:ffff:ffff:ffff",
      "2001:10::1",
      "2001:1f:ffff:ffff:ffff:ffff:ffff:ffff",
      "2001:20::1",
      "2001:2f:ffff:ffff:ffff:ffff:ffff:ffff",
    ];
    for (const ip of blocked) {
      expect(isBlockedIp(ip)).toBe(true);
    }
    const allowed = [
      "192.88.98.1",
      "192.88.100.1",
      "3fff:1000::1",
      "2001:2:1::1",
      "2001:30::1",
      "2001:4860:4860::8888",
      "2606:4700:4700::1111",
    ];
    for (const ip of allowed) {
      expect(isBlockedIp(ip)).toBe(false);
    }
    expect(validateFetchUrl("https://[3fff::1]/").ok).toBe(false);
    expect(validateFetchUrl("https://[2001:2::1]/").ok).toBe(false);
    expect(validateFetchUrl("https://[2001:10::1]/").ok).toBe(false);
    expect(validateFetchUrl("https://[2001:20::1]/").ok).toBe(false);
    expect(validateFetchUrl("https://[2606:4700::1111]/").ok).toBe(true);
  });

  test("fails closed on invalid or unparseable IP strings", () => {
    for (const bad of ["", "not-an-ip", "999.0.0.1", "127.0.1", "fe80::1%eth0", "1::2::3", "::ffff:999.1.1.1"]) {
      expect(isBlockedIp(bad)).toBe(true);
    }
  });
});

describe("validateFetchUrl", () => {
  test("rejects disallowed schemes, credentials, empty hostnames, and literal blocked IPs", () => {
    expect(validateFetchUrl("file:///etc/passwd").ok).toBe(false);
    expect(validateFetchUrl("ftp://example.com/resource").ok).toBe(false);
    expect(validateFetchUrl("http://user:pass@example.com/").ok).toBe(false);
    expect(validateFetchUrl("https://token@example.com/").ok).toBe(false);
    expect(validateFetchUrl("http://127.0.0.1/").ok).toBe(false);
    expect(validateFetchUrl("http://169.254.169.254/latest/meta-data").ok).toBe(false);
    expect(validateFetchUrl("http://[::1]/").ok).toBe(false);
    expect(validateFetchUrl("http://[::ffff:7f00:1]/").ok).toBe(false);
    expect(validateFetchUrl("not a url").ok).toBe(false);
  });

  test("rejects literal documentation, site-local, and IPv4-translated addresses", () => {
    for (const url of [
      "https://192.0.2.1/",
      "https://198.51.100.7/",
      "https://203.0.113.9/",
      "https://[fec0::1]/",
      "https://[::ffff:0:169.254.169.254]/",
    ]) {
      expect(validateFetchUrl(url).ok).toBe(false);
    }
    expect(validateFetchUrl("https://198.51.99.7/").ok).toBe(true);
  });

  test("accepts valid http and https URLs with public hosts or public literal IPs", () => {
    const r1 = validateFetchUrl("https://example.com/docs?q=1");
    expect(r1.ok).toBe(true);
    expect(validateFetchUrl("http://93.184.216.34/").ok).toBe(true);
    expect(validateFetchUrl("http://[2606:2800:220:1:248:1893:25c8:1946]/").ok).toBe(true);
  });
});

describe("safeFetch", () => {
  test("resolves DNS once per hop and passes the pinned IP directly to request (anti-rebinding)", async () => {
    let lookupCalls = 0;
    const seenTargets: FetchTarget[] = [];

    const lookup = async (_hostname: string): Promise<readonly LookupEntry[]> => {
      lookupCalls += 1;
      if (lookupCalls === 1) return [{ address: "93.184.216.34", family: 4 }];
      return [{ address: "127.0.0.1", family: 4 }];
    };

    const request = async (target: FetchTarget) => {
      seenTargets.push(target);
      return {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
        body: Buffer.from("ok", "utf8"),
        truncated: false,
      };
    };

    const res = await safeFetch("https://rebind.example/data", { lookup, request });
    expect(lookupCalls).toBe(1);
    expect(seenTargets).toHaveLength(1);
    expect(seenTargets[0]!.ip).toBe("93.184.216.34");
    expect(seenTargets[0]!.hostHeader).toBe("rebind.example");
    expect(seenTargets[0]!.servername).toBe("rebind.example");
    expect(res.status).toBe(200);
    expect(res.body.toString("utf8")).toBe("ok");
  });

  test("fails closed when DNS returns empty list or includes any blocked IP", async () => {
    let requestCalled = false;
    const request = async () => {
      requestCalled = true;
      return { status: 200, headers: {}, body: Buffer.alloc(0), truncated: false };
    };

    await expect(
      safeFetch("https://empty.example/", { lookup: async () => [], request }),
    ).rejects.toThrow(/no addresses/i);

    await expect(
      safeFetch("https://mixed.example/", {
        lookup: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "127.0.0.1", family: 4 },
        ],
        request,
      }),
    ).rejects.toThrow(/blocked/i);

    expect(requestCalled).toBe(false);
  });

  test("re-checks SSRF rules on redirect to metadata IP or private hostname", async () => {
    const lookup = async (hostname: string): Promise<readonly LookupEntry[]> => {
      if (hostname === "public.example") return [{ address: "93.184.216.34", family: 4 }];
      if (hostname === "internal.example") return [{ address: "127.0.0.1", family: 4 }];
      throw new Error(`unexpected lookup: ${hostname}`);
    };

    await expect(
      safeFetch("https://public.example/start", {
        lookup,
        request: async () => ({
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data" },
          body: Buffer.alloc(0),
          truncated: false,
        }),
      }),
    ).rejects.toThrow(/blocked/i);

    await expect(
      safeFetch("https://public.example/start", {
        lookup,
        request: async (target): Promise<RawFetchResponse> => {
          if (target.url.hostname === "public.example") {
            return {
              status: 302,
              headers: { location: "https://internal.example/secret" },
              body: Buffer.alloc(0),
              truncated: false,
            };
          }
          throw new Error("should never connect to internal.example");
        },
      }),
    ).rejects.toThrow(/blocked/i);
  });

  test("follows valid relative redirects and rejects loops exceeding maxRedirects", async () => {
    const lookup = async (_hostname: string): Promise<readonly LookupEntry[]> => [
      { address: "93.184.216.34", family: 4 },
    ];

    const res = await safeFetch("https://example.com/old", {
      lookup,
      request: async (target): Promise<RawFetchResponse> => {
        if (target.url.pathname === "/old") {
          return {
            status: 301,
            headers: { location: "/new" },
            body: Buffer.alloc(0),
            truncated: false,
          };
        }
        return {
          status: 200,
          headers: { "content-type": "text/plain" },
          body: Buffer.from("arrived", "utf8"),
          truncated: false,
        };
      },
    });
    expect(res.url).toBe("https://example.com/new");
    expect(res.redirects).toBe(1);
    expect(res.body.toString("utf8")).toBe("arrived");

    await expect(
      safeFetch("https://example.com/loop", {
        maxRedirects: 2,
        lookup,
        request: async () => ({
          status: 302,
          headers: { location: "/loop" },
          body: Buffer.alloc(0),
          truncated: false,
        }),
      }),
    ).rejects.toThrow(/too many redirects/i);
  });

  test("defaultRequest coalesces many tiny chunks without large heap growth and still truncates at maxBytes", async () => {
    const total = 80_000;
    let phase = 0;
    let baseline = 0;
    let retainedDelta = 0;
    const server = http.createServer((_req, res) => {
      if (phase === 1) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("y".repeat(500));
        return;
      }
      res.writeHead(200, { "content-type": "text/plain", "transfer-encoding": "chunked" });
      let sent = 0;
      const push = () => {
        for (let i = 0; i < 2_000 && sent < total - 1; i++, sent++) res.write("a");
        if (sent < total - 1) {
          setImmediate(push);
          return;
        }
        setTimeout(() => {
          Bun.gc(true);
          retainedDelta = process.memoryUsage().heapUsed - baseline;
          res.write("a");
          res.end();
        }, 100);
      };
      push();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const target = (maxBytes: number): FetchTarget => ({
        url: new URL(`http://127.0.0.1:${port}/`),
        ip: "127.0.0.1",
        family: 4,
        hostHeader: `127.0.0.1:${port}`,
        servername: "127.0.0.1",
        timeoutMs: 5_000,
        maxBytes,
      });
      Bun.gc(true);
      baseline = process.memoryUsage().heapUsed;
      const res = await defaultRequest(target(1024 * 1024));
      expect(res.status).toBe(200);
      expect(res.truncated).toBe(false);
      expect(res.body.byteLength).toBe(total);
      expect(retainedDelta).toBeLessThan(4 * 1024 * 1024);

      phase = 1;
      const cut = await defaultRequest(target(200));
      expect(cut.truncated).toBe(true);
      expect(cut.body.toString("utf8")).toBe("y".repeat(200));
    } finally {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    }
  });
});
