import crypto from "node:crypto";

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

const seq = (...parts: Buffer[]) => der(0x30, ...parts);
const set = (...parts: Buffer[]) => der(0x31, ...parts);
const ctx = (num: number, ...parts: Buffer[]) => der(0xa0 | num, ...parts);
const oid = (hex: string) => der(0x06, Buffer.from(hex, "hex"));
const octetString = (buf: Buffer) => der(0x04, buf);
const bitString = (buf: Buffer, unusedBits = 0) => der(0x03, Buffer.from([unusedBits]), buf);
const utf8 = (s: string) => der(0x0c, Buffer.from(s, "utf8"));

function derInt(value: Buffer): Buffer {
  return der(0x02, (value[0]! & 0x80) !== 0 ? Buffer.concat([Buffer.from([0]), value]) : value);
}

function utcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, "0");
  const yy = pad(date.getUTCFullYear() % 100);
  const str = `${yy}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return der(0x17, Buffer.from(str, "ascii"));
}

function name(commonName: string): Buffer {
  return seq(set(seq(oid("550403"), utf8(commonName))));
}

function sanExtension(dnsNames: string[], ipAddresses: string[]): Buffer {
  const entries: Buffer[] = [];
  for (const dns of dnsNames) {
    entries.push(der(0x82, Buffer.from(dns, "ascii")));
  }
  for (const ip of ipAddresses) {
    const octets = ip.split(".").map((n) => Number(n));
    entries.push(der(0x87, Buffer.from(octets)));
  }
  return seq(oid("551d11"), octetString(seq(...entries)));
}

function basicConstraintsExtension(isCa: boolean): Buffer {
  const value = isCa ? seq(der(0x01, Buffer.from([0xff]))) : seq();
  return seq(oid("551d13"), der(0x01, Buffer.from([0xff])), octetString(value));
}

function toPem(label: string, buf: Buffer): string {
  const b64 = buf.toString("base64").match(/.{1,64}/g)?.join("\n") ?? "";
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

function issueCert(opts: {
  subjectCn: string;
  issuerCn: string;
  issuerPrivateKey: crypto.KeyObject;
  publicKey: crypto.KeyObject;
  isCa: boolean;
  dnsNames?: string[];
  ipAddresses?: string[];
}): string {
  const serial = crypto.randomBytes(8);
  serial[0] = (serial[0]! & 0x7f) | 0x40;
  const now = new Date(Date.now() - 60_000);
  const later = new Date(Date.now() + 24 * 60 * 60_000);
  const algId = seq(oid("2a8648ce3d040302"));
  const spki = opts.publicKey.export({ type: "spki", format: "der" });

  const exts: Buffer[] = [basicConstraintsExtension(opts.isCa)];
  if ((opts.dnsNames?.length ?? 0) > 0 || (opts.ipAddresses?.length ?? 0) > 0) {
    exts.push(sanExtension(opts.dnsNames ?? [], opts.ipAddresses ?? []));
  }

  const tbs = seq(
    ctx(0, derInt(Buffer.from([2]))),
    derInt(serial),
    algId,
    name(opts.issuerCn),
    seq(utcTime(now), utcTime(later)),
    name(opts.subjectCn),
    spki,
    ctx(3, seq(...exts)),
  );

  const signature = crypto.sign("sha256", tbs, opts.issuerPrivateKey);
  return toPem("CERTIFICATE", seq(tbs, algId, bitString(signature)));
}

export interface TestTlsBundle {
  caCert: string;
  localhostCert: string;
  localhostPriv: string;
  otherNameCert: string;
  otherNamePriv: string;
  ipOnlyCert: string;
  ipOnlyPriv: string;
  selfSignedCert: string;
  selfSignedPriv: string;
}

export function createTestTlsBundle(): TestTlsBundle {
  const caPair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const caCert = issueCert({
    subjectCn: "Test Root CA",
    issuerCn: "Test Root CA",
    issuerPrivateKey: caPair.privateKey,
    publicKey: caPair.publicKey,
    isCa: true,
  });

  const makeLeaf = (cn: string, dnsNames: string[], ipAddresses: string[], selfSigned = false) => {
    const pair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const cert = issueCert({
      subjectCn: cn,
      issuerCn: selfSigned ? cn : "Test Root CA",
      issuerPrivateKey: selfSigned ? pair.privateKey : caPair.privateKey,
      publicKey: pair.publicKey,
      isCa: false,
      dnsNames,
      ipAddresses,
    });
    const priv = pair.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    return { cert, priv };
  };

  const localhost = makeLeaf("localhost", ["localhost"], []);
  const other = makeLeaf("other.example", ["other.example"], []);
  const ipOnly = makeLeaf("127.0.0.1", [], ["127.0.0.1"]);
  const selfSigned = makeLeaf("localhost", ["localhost"], [], true);

  return {
    caCert,
    localhostCert: localhost.cert,
    localhostPriv: localhost.priv,
    otherNameCert: other.cert,
    otherNamePriv: other.priv,
    ipOnlyCert: ipOnly.cert,
    ipOnlyPriv: ipOnly.priv,
    selfSignedCert: selfSigned.cert,
    selfSignedPriv: selfSigned.priv,
  };
}
