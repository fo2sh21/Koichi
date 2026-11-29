declare const KOICHI_COMPILED: string | undefined;

export function isCompiled(): boolean {
  return typeof KOICHI_COMPILED !== "undefined" && KOICHI_COMPILED === "1";
}
