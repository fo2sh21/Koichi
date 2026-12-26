export interface ToolInputIssue {
  readonly code?: string;
  readonly path: readonly PropertyKey[];
  readonly message: string;
  readonly keys?: readonly string[];
  /** A list of JSON types from outside schemas; Zod's own issues carry a text here. */
  readonly expected?: unknown;
}

/** What a tool's input check must offer. Zod types fit it as they are; outside tools bring a JSON Schema. */
export interface ToolInputSchema {
  safeParse(data: unknown): { success: true; data?: unknown } | { success: false; error: { issues: readonly ToolInputIssue[] } };
  /** Sent to the model as given (minus `$schema`), in place of a schema derived from a Zod type. */
  readonly rawJsonSchema?: Record<string, unknown>;
  /** Cleaned copy of `rawJsonSchema` for the model; validation still uses the raw one. */
  readonly modelJsonSchema?: Record<string, unknown>;
}
