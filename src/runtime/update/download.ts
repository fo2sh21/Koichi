import { createHash } from "node:crypto";
import { createWriteStream, promises as fs } from "node:fs";
import { assertHttpsOrLoopback } from "../../config/update-url.ts";

export type FetchBytes = (url: string, init?: RequestInit) => Promise<Response>;

export async function downloadAsset(opts: {
  url: string;
  expectedSize: number;
  sha256: string;
  destPath: string;
  headers?: Record<string, string>;
  fetchFn?: FetchBytes;
}): Promise<{ bytes: number }> {
  if (!Number.isInteger(opts.expectedSize) || opts.expectedSize <= 0) {
    throw new Error("download size must be a positive integer");
  }
  const doFetch: FetchBytes = opts.fetchFn ?? ((url, init) => fetch(url, init));
  let res: Response;
  try {
    res = await doFetch(opts.url, opts.headers !== undefined ? { headers: opts.headers } : undefined);
  } catch (e) {
    throw new Error(`failed to download ${opts.url}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (res.url.length > 0) assertHttpsOrLoopback(res.url);
  if (!res.ok || !res.body) {
    throw new Error(`failed to download ${opts.url}: HTTP ${res.status}`);
  }
  const declared = res.headers.get("content-length");
  if (declared !== null) {
    const n = Number(declared);
    if (!Number.isInteger(n) || n < 0) throw new Error(`download has an invalid Content-Length: ${JSON.stringify(declared)}`);
    if (n !== opts.expectedSize) {
      throw new Error(`download size ${n} does not match manifest size ${opts.expectedSize}`);
    }
  }
  const hash = createHash("sha256");
  const out = createWriteStream(opts.destPath, { flags: "wx" });
  let received = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      out.on("error", reject);
      out.on("finish", resolve);
      const reader = res.body!.getReader();
      const pump = (): void => {
        reader.read().then(
          ({ done, value }) => {
            if (done) {
              out.end();
              return;
            }
            received += value.byteLength;
            if (received > opts.expectedSize) {
              reader.cancel().catch(() => undefined);
              out.destroy(new Error(`download is larger than manifest size ${opts.expectedSize}`));
              return;
            }
            hash.update(value);
            if (!out.write(value)) {
              out.once("drain", pump);
            } else {
              pump();
            }
          },
          (e: unknown) => {
            out.destroy(e instanceof Error ? e : new Error(String(e)));
          },
        );
      };
      pump();
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "EEXIST") {
      await fs.unlink(opts.destPath).catch(() => undefined);
    }
    throw new Error(`failed to download ${opts.url}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (received !== opts.expectedSize) {
    await fs.unlink(opts.destPath).catch(() => undefined);
    throw new Error(`download is ${received} bytes but the manifest declares ${opts.expectedSize}`);
  }
  const digest = hash.digest("hex");
  if (digest !== opts.sha256) {
    await fs.unlink(opts.destPath).catch(() => undefined);
    throw new Error("download sha256 does not match the manifest; refusing to install");
  }
  return { bytes: received };
}
