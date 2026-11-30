export type UserId = string;

export interface User {
  id: UserId;
  name: string;
}

// @ts-expect-error: erasableSyntaxOnly forbids enums; the fixture needs a real enum for LSP gold
export enum Role {
  Admin = "admin",
  Member = "member",
  Guest = "guest",
}

export type Status = "active" | "suspended";
