import { describe, expect, test } from "bun:test";
import { valueFacts } from "../src/context/fold/value-facts.ts";

describe("valueFacts skips secret-named keys", () => {
  test("env-style secret names are not kept", () => {
    expect(valueFacts("DB_PASSWORD=84729561\nSESSION_TOKEN=99887766\nport=8080")).toEqual(["port=8080"]);
  });

  test("lowercase secret suffixes are not kept", () => {
    expect(valueFacts("db_password=9999 apikey: 12345 retries=3")).toEqual(["retries=3"]);
  });
});
