import type { User, UserId } from "./types.ts";
import { Role } from "./types.ts";

export class Account implements User {
  id: UserId;
  name: string;
  role: Role = Role.Member;
  readonly createdAt: number = Date.now();

  constructor(id: UserId, name: string) {
    this.id = id;
    this.name = name;
  }

  promote(): void {
    this.role = Role.Admin;
  }

  describe(prefix: string): string;
  describe(prefix: string, loud: boolean): string;
  describe(prefix: string, loud?: boolean): string {
    const label = `${prefix}:${this.name}`;
    return loud === true ? label.toUpperCase() : label;
  }
}
