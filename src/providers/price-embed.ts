import snapshotModule from "./price-snapshot.json" with { type: "file" };

export const EMBEDDED_SNAPSHOT_PATH: string = snapshotModule as unknown as string;
