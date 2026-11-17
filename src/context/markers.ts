const NOTE_TAG = /<(\/?harness-note)/gi;

export function escapeMarkers(text: string): string {
  return text.replace(NOTE_TAG, "&lt;$1");
}

export function harnessNote(text: string): string {
  return `<harness-note>\n${escapeMarkers(text)}\n</harness-note>`;
}
