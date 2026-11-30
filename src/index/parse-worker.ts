import { extract } from "./extract.ts";

interface Job {
  id: number;
  lang: string;
  text: string;
}

const scope = globalThis as unknown as { onmessage: ((ev: MessageEvent<Job>) => void) | null; postMessage(msg: unknown): void };

scope.onmessage = (ev) => {
  const { id, lang, text } = ev.data;
  extract(lang, text).then(
    (result) => scope.postMessage({ id, result }),
    (e: unknown) => scope.postMessage({ id, error: e instanceof Error ? e.message : String(e) }),
  );
};
