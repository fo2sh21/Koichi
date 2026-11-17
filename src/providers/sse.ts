// Chunks can split a line, a multi-byte character or a CRLF pair: decode in streaming mode and cut only complete lines.
export async function* sseData(body: AsyncIterable<Uint8Array>): AsyncIterable<string> {
  const decoder = new TextDecoder("utf-8");
  let buf = "";
  let data: string[] = [];
  const takeLines = function* (final: boolean): Generator<string> {
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl === -1) {
        if (final && buf.length > 0) {
          const line = buf;
          buf = "";
          yield* handle(line.replace(/\r$/, ""));
        }
        return;
      }
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      yield* handle(line);
    }
  };
  const handle = function* (line: string): Generator<string> {
    if (line === "") {
      if (data.length > 0) yield data.join("\n");
      data = [];
      return;
    }
    if (line.startsWith(":")) return;
    if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  };
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    yield* takeLines(false);
  }
  buf += decoder.decode();
  yield* takeLines(true);
  if (data.length > 0) yield data.join("\n");
}
