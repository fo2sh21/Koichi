export function formatId(id: string): string;
export function formatId(id: string, pad: number): string;
export function formatId(id: string, pad?: number): string {
  return pad === undefined ? `#${id}` : `#${id}`.padStart(pad, "0");
}

export async function fetchName(id: string): Promise<string> {
  return `user-${id}`;
}
