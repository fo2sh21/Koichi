export interface ToolInputIssue {
  readonly code?: string;
  readonly path: readonly PropertyKey[];
  readonly message: string;
  readonly keys?: readonly string[];
  readonly expected?: readonly string[];
}

/** What a tool's input check must offer. Zod types fit it as they are; outside tools bring a JSON Schema. */
export interface ToolInputSchema {
  // Zod's own issues carry an `expected` text, so the generic contract keeps them open.
  safeParse(data: unknown): { success: true; data?: unknown } | { success: false; error: { issues: readonly any[] } };
  /** Sent to the model as given (minus `$schema`), in place of a schema derived from a Zod type. */
  readonly rawJsonSchema?: Record<string, unknown>;
}
