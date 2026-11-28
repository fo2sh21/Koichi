import type { TranscriptView } from "./views/transcript.ts";

interface ScrollKeyEvent {
  name: string;
  shift?: boolean;
  preventDefault(): void;
}

export function handleTranscriptScroll(key: ScrollKeyEvent, transcript: TranscriptView, pageRows: number): boolean {
  if (key.name !== "pageup" && key.name !== "pagedown" && !(key.shift === true && (key.name === "up" || key.name === "down"))) {
    return false;
  }
  key.preventDefault();
  if (key.name === "pageup") transcript.node.scrollBy(-pageRows);
  else if (key.name === "pagedown") transcript.node.scrollBy(pageRows);
  else transcript.node.scrollBy(key.name === "up" ? -1 : 1);
  return true;
}
