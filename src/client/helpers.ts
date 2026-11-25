import type { z } from "zod";
import type { SessionsCreateParams, SessionsCreateResult } from "../protocol/sessions.ts";
import type { ApprovalsRespondParams, ApprovalsRespondResult, PromptParams, PromptResult } from "../protocol/turns.ts";
import type { DaemonClient } from "./types.ts";

export function createSession(
  client: DaemonClient,
  params: z.infer<typeof SessionsCreateParams>,
): Promise<z.infer<typeof SessionsCreateResult>> {
  return client.request("sessions.create", params);
}

export function prompt(
  client: DaemonClient,
  params: z.infer<typeof PromptParams>,
): Promise<z.infer<typeof PromptResult>> {
  return client.request("prompt", params);
}

export function respond(
  client: DaemonClient,
  params: z.infer<typeof ApprovalsRespondParams>,
): Promise<z.infer<typeof ApprovalsRespondResult>> {
  return client.request("approvals.respond", params);
}
