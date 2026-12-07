import { expect, test } from "bun:test";
import { normalizeThread, senderLabel } from "./gchat.ts";

test("normalizeThread accepts bare ids and full thread names", () => {
  expect(normalizeThread("spaces/AAA", "T1")).toBe("spaces/AAA/threads/T1");
  expect(normalizeThread("spaces/AAA", "spaces/BBB/threads/T2")).toBe("spaces/BBB/threads/T2");
  expect(() => normalizeThread("spaces/AAA", "spaces/AAA/messages/M1")).toThrow();
});

test("senderLabel prefers API display name, then cache, then raw id", () => {
  const cache = { "users/1": { name: "Ada" } };
  expect(senderLabel({ name: "users/1", displayName: "Bot" }, cache)).toBe("Bot");
  expect(senderLabel({ name: "users/1" }, cache)).toBe("Ada");
  expect(senderLabel({ name: "users/2" }, cache)).toBe("users/2");
});

test("cardText flattens legacy and v2 cards to plain text", async () => {
  const { cardText } = await import("./gchat.ts");
  const legacy = { cards: [{ header: { title: "Birthdays", subtitle: "Today" },
    sections: [{ widgets: [{ textParagraph: { text: "<b>Ada</b> | Eng<br><b>Bob</b> &amp; co" } }] }] }] };
  expect(cardText(legacy)).toBe("Birthdays\nToday\nAda | Eng\nBob & co");
  expect(cardText({ cardsV2: [{ card: { header: { title: "Hi" } } }] })).toBe("Hi");
  expect(cardText({})).toBe("");
});

test("unnamedUsers keeps only users without a display name", async () => {
  const { unnamedUsers } = await import("./gchat.ts");
  expect(unnamedUsers([{ name: "users/1", displayName: "A" }, { name: "users/2" }])).toEqual(["users/2"]);
});
