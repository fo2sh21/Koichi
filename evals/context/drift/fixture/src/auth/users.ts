import { randomToken, safeEqual, sha256Hex } from "../util/tokens.ts";

export interface User {
  id: string;
  email: string;
  salt: string;
  passwordHash: string;
  createdAt: number;
}

type PasswordChanged = (userId: string) => void;

function hashPassword(password: string, salt: string): string {
  return sha256Hex(`${salt}:${password}`);
}

export class UserStore {
  private byId = new Map<string, User>();
  private byEmail = new Map<string, string>();
  private listeners: PasswordChanged[] = [];

  constructor(private readonly now: () => number = () => Date.now()) {}

  create(email: string, password: string): User {
    const key = email.trim().toLowerCase();
    if (this.byEmail.has(key)) throw new Error("email already registered");
    const salt = randomToken(16);
    const user: User = { id: randomToken(8), email: key, salt, passwordHash: hashPassword(password, salt), createdAt: this.now() };
    this.byId.set(user.id, user);
    this.byEmail.set(key, user.id);
    return user;
  }

  findByEmail(email: string): User | undefined {
    const id = this.byEmail.get(email.trim().toLowerCase());
    return id === undefined ? undefined : this.byId.get(id);
  }

  findById(id: string): User | undefined {
    return this.byId.get(id);
  }

  verifyPassword(email: string, password: string): User | undefined {
    const user = this.findByEmail(email);
    if (!user) return undefined;
    return safeEqual(user.passwordHash, hashPassword(password, user.salt)) ? user : undefined;
  }

  setPassword(userId: string, password: string): void {
    const user = this.byId.get(userId);
    if (!user) throw new Error("unknown user");
    user.salt = randomToken(16);
    user.passwordHash = hashPassword(password, user.salt);
    for (const fn of this.listeners) fn(userId);
  }

  onPasswordChanged(fn: PasswordChanged): void {
    this.listeners.push(fn);
  }
}
