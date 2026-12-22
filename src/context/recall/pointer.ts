import { stripLastFramedBlock } from "../fold/read-carry.ts";

const OPEN = "<recall-pointer>";
const CLOSE = "</recall-pointer>";
export const RECALL_POINTER = 'Older tool outputs are stashed, not lost: context_list shows their handles, context_expand("<handle>") shows one verbatim, history_find searches their text.';

export function appendRecallPointer(text: string): string {
  return `${text}\n\n${OPEN}${RECALL_POINTER}${CLOSE}`;
}

export function stripRecallPointer(text: string): string {
  return stripLastFramedBlock(text, "recall-pointer");
}
