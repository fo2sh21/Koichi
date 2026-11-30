export { Account as UserAccount } from "./account.ts";

export default class Registry {
  private ids: string[] = [];

  add(id: string): void {
    this.ids.push(id);
  }

  count(): number {
    return this.ids.length;
  }
}
