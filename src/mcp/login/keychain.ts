import type { KeychainStore } from "../link.ts";

export const KEYCHAIN_SERVICE = "koichi-mcp";
export const NO_KEYCHAIN_MESSAGE = "no system keychain is available, so Koichi cannot keep a login";

export class NoKeychainError extends Error {
  constructor() {
    super(NO_KEYCHAIN_MESSAGE);
    this.name = "NoKeychainError";
  }
}

interface BunSecretsLike {
  get(options: { service: string; name: string }): Promise<string | null>;
  set(options: { service: string; name: string; value: string }): Promise<void>;
  delete(options: { service: string; name: string }): Promise<boolean>;
}

function findBunSecrets(): BunSecretsLike | null {
  const host = globalThis as { Bun?: { secrets?: Partial<BunSecretsLike> } };
  const secrets = host.Bun?.secrets;
  if (
    !secrets ||
    typeof secrets.get !== "function" ||
    typeof secrets.set !== "function" ||
    typeof secrets.delete !== "function"
  ) {
    return null;
  }
  return secrets as BunSecretsLike;
}

export function systemKeychain(): KeychainStore | null {
  const secrets = findBunSecrets();
  if (!secrets) return null;
  return {
    async get(name: string): Promise<string | null> {
      try {
        return await secrets.get({ service: KEYCHAIN_SERVICE, name });
      } catch {
        throw new NoKeychainError();
      }
    },
    async set(name: string, value: string): Promise<void> {
      try {
        await secrets.set({ service: KEYCHAIN_SERVICE, name, value });
      } catch {
        throw new NoKeychainError();
      }
    },
    async delete(name: string): Promise<boolean> {
      try {
        return await secrets.delete({ service: KEYCHAIN_SERVICE, name });
      } catch {
        throw new NoKeychainError();
      }
    },
  };
}

export function requireKeychain(keychain: KeychainStore | null | undefined): KeychainStore {
  if (!keychain) throw new NoKeychainError();
  return keychain;
}
