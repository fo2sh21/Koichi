declare const KOICHI_COMPILED: string | undefined;

export function isCompiled(): boolean {
  return typeof KOICHI_COMPILED !== "undefined" && KOICHI_COMPILED === "1";
}

export function workerUrl(repoPath: string, devUrl: URL): URL {
  return isCompiled() ? new URL(`./${repoPath}`, import.meta.url) : devUrl;
}
