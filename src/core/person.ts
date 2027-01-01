export interface PersonLike {
  readonly kind?: string;
  readonly actsAsUser?: boolean;
  readonly name?: string;
}

export function countsAsPerson(client: PersonLike | null | undefined): boolean {
  return client?.kind === "human" || (client?.kind === "agent" && client.actsAsUser === true);
}

export function actingProgram(client: PersonLike | null | undefined): string | undefined {
  return client?.kind === "agent" && client.actsAsUser === true && typeof client.name === "string" ? client.name : undefined;
}
