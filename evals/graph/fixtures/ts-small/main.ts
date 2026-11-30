import { Account } from "./account.ts";
import { DEFAULT_TIMEOUT, makeId } from "./consts.ts";
import { Shapes } from "./shapes.ts";
import Registry, { UserAccount } from "./store.ts";
import { fetchName, formatId } from "./util.ts";

export async function run(): Promise<string> {
  const a = new Account(makeId("a"), "ada");
  a.promote();
  const b = new UserAccount(makeId("b"), "bob");
  const reg = new Registry();
  reg.add(a.id);
  const label = formatId(a.id) + formatId(b.id, 8);
  const box: Shapes.Box = new Shapes.Square(3);
  const total = Shapes.area(box) + DEFAULT_TIMEOUT + reg.count();
  return `${label}:${total}:${await fetchName("x")}`;
}
