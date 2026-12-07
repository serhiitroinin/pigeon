import { HttpClient } from "../lib/http.ts";
import { getValidAccessToken, type OAuth2Config } from "../lib/oauth2.ts";
import { readConfig, writeConfig } from "../lib/config.ts";
import type { AccountConfig } from "../types.ts";

// Google Chat API v1 (user auth). Only works for Google Workspace accounts, and the
// Cloud project must have the Chat API enabled with a Chat app configured.

const CHAT_BASE_URL = "https://chat.googleapis.com/v1";
const PEOPLE_BASE_URL = "https://people.googleapis.com/v1";

export const CHAT_OAUTH2_CONFIG: OAuth2Config = {
  authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  scopes: [
    "https://www.googleapis.com/auth/chat.spaces.readonly",
    "https://www.googleapis.com/auth/chat.messages",
    "https://www.googleapis.com/auth/chat.memberships.readonly",
    "https://www.googleapis.com/auth/chat.users.readstate.readonly",
    // People API: the Chat API omits human display names under user auth.
    "https://www.googleapis.com/auth/directory.readonly",
  ],
};

// ── Types ────────────────────────────────────────────────────────

export type SpaceType = "SPACE" | "GROUP_CHAT" | "DIRECT_MESSAGE";

export interface ChatSpace {
  name: string; // spaces/AAAA
  spaceType: SpaceType;
  displayName?: string;
  lastActiveTime?: string;
  spaceUri?: string;
}

export interface ChatUser {
  name: string; // users/123
  type?: "HUMAN" | "BOT";
  displayName?: string;
  email?: string;
}

export interface ChatMessage {
  name: string; // spaces/AAAA/messages/BBBB
  sender: ChatUser;
  createTime: string;
  text?: string;
  thread?: { name: string };
  threadReply?: boolean;
  attachment?: { contentName?: string; contentType?: string }[];
  cards?: unknown[];
  cardsV2?: unknown[];
  deletionMetadata?: unknown;
}

interface Membership {
  member?: ChatUser;
}

/** Keychain namespace for Chat tokens — separate from the Gmail tokens (pigeon-<alias>). */
export function chatToolName(account: AccountConfig): string {
  return `pigeon-chat-${account.alias}`;
}

async function token(account: AccountConfig): Promise<string> {
  try {
    return await getValidAccessToken(chatToolName(account), CHAT_OAUTH2_CONFIG, "pigeon");
  } catch (e) {
    const msg = (e as Error).message;
    if (msg.startsWith("Not logged in")) {
      throw new Error(`Chat not authorized for "${account.alias}". Run: pigeon chat login ${account.alias}`);
    }
    throw e;
  }
}

export async function chatClient(account: AccountConfig): Promise<HttpClient> {
  return new HttpClient({
    baseUrl: CHAT_BASE_URL,
    headers: { Authorization: `Bearer ${await token(account)}` },
  });
}

// ── Spaces ───────────────────────────────────────────────────────

export async function listSpaces(account: AccountConfig): Promise<ChatSpace[]> {
  const http = await chatClient(account);
  const spaces: ChatSpace[] = [];
  let pageToken = "";
  do {
    const res = await http.get<{ spaces?: ChatSpace[]; nextPageToken?: string }>("/spaces", {
      pageSize: "1000",
      pageToken,
    });
    spaces.push(...(res.spaces ?? []));
    pageToken = res.nextPageToken ?? "";
  } while (pageToken);
  return spaces.sort((a, b) => (b.lastActiveTime ?? "").localeCompare(a.lastActiveTime ?? ""));
}

export async function getSpace(account: AccountConfig, space: string): Promise<ChatSpace> {
  const http = await chatClient(account);
  return http.get<ChatSpace>(`/${space}`);
}

export async function findDirectMessage(account: AccountConfig, email: string): Promise<ChatSpace> {
  const http = await chatClient(account);
  return http.get<ChatSpace>("/spaces:findDirectMessage", { name: `users/${email}` });
}

export async function listMembers(account: AccountConfig, space: string): Promise<ChatUser[]> {
  const http = await chatClient(account);
  const res = await http.get<{ memberships?: Membership[] }>(`/${space}/members`, { pageSize: "100" });
  return (res.memberships ?? []).map((m) => m.member).filter((m): m is ChatUser => !!m);
}

export async function lastReadTime(account: AccountConfig, space: string): Promise<string | undefined> {
  const http = await chatClient(account);
  const id = space.replace(/^spaces\//, "");
  const res = await http.get<{ lastReadTime?: string }>(`/users/me/spaces/${id}/spaceReadState`);
  return res.lastReadTime;
}

/**
 * Resolve a user-supplied space reference to a resource name:
 *   spaces/AAAA | AAAA | someone@example.com (DM) | display-name substring
 */
export async function resolveSpace(account: AccountConfig, input: string): Promise<string> {
  if (input.startsWith("spaces/")) return input.split("/").slice(0, 2).join("/");
  if (input.includes("@")) return (await findDirectMessage(account, input)).name;

  const spaces = await listSpaces(account);
  const byId = spaces.find((s) => s.name === `spaces/${input}`);
  if (byId) return byId.name;

  const needle = input.toLowerCase();
  const matches = spaces.filter((s) => s.displayName?.toLowerCase().includes(needle));
  const exact = matches.filter((s) => s.displayName?.toLowerCase() === needle);
  if (exact.length === 1) return exact[0]!.name;
  if (matches.length === 1) return matches[0]!.name;
  if (matches.length > 1) {
    const names = matches.slice(0, 10).map((s) => `${s.name} (${s.displayName})`).join(", ");
    throw new Error(`"${input}" matches ${matches.length} spaces: ${names}`);
  }
  throw new Error(`No space matching "${input}". For a DM, pass the person's email.`);
}

// ── Messages ─────────────────────────────────────────────────────

export interface MessageQuery {
  limit?: number;
  since?: string; // RFC3339
  thread?: string; // spaces/X/threads/Y
}

/** Most recent messages, returned oldest → newest. */
export async function listMessages(
  account: AccountConfig,
  space: string,
  q: MessageQuery = {},
): Promise<ChatMessage[]> {
  const http = await chatClient(account);
  const limit = q.limit ?? 25;
  const filters: string[] = [];
  if (q.since) filters.push(`createTime > "${q.since}"`);
  if (q.thread) filters.push(`thread.name = ${q.thread}`);

  const messages: ChatMessage[] = [];
  let pageToken = "";
  do {
    const res = await http.get<{ messages?: ChatMessage[]; nextPageToken?: string }>(`/${space}/messages`, {
      pageSize: String(Math.min(limit - messages.length, 1000)),
      orderBy: "createTime desc",
      filter: filters.join(" AND "),
      pageToken,
    });
    messages.push(...(res.messages ?? []));
    pageToken = res.nextPageToken ?? "";
  } while (pageToken && messages.length < limit);

  return messages.filter((m) => !m.deletionMetadata).reverse();
}

export async function sendMessage(
  account: AccountConfig,
  space: string,
  text: string,
  thread?: string,
): Promise<ChatMessage> {
  const http = await chatClient(account);
  const body: Record<string, unknown> = { text };
  let path = `/${space}/messages`;
  if (thread) {
    body.thread = { name: thread };
    path += "?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD";
  }
  return http.post<ChatMessage>(path, body);
}

/** Accept a full thread name, a message name, or a bare thread id. */
export function normalizeThread(space: string, input: string): string {
  if (input.startsWith("spaces/")) {
    const [, spaceId, kind, id] = input.split("/");
    if (kind === "threads" && id) return `spaces/${spaceId}/threads/${id}`;
    throw new Error(`Not a thread name: ${input}`);
  }
  return `${space}/threads/${input}`;
}

// ── People (display names) ───────────────────────────────────────

const USER_CACHE = "chat-users";
type UserCache = Record<string, { name: string; email?: string }>;

interface Person {
  resourceName?: string;
  names?: { displayName?: string }[];
  emailAddresses?: { value?: string }[];
}

/**
 * Map users/<id> → { name, email } via the People API, cached on disk.
 * Best-effort: on failure (People API disabled, external user) the id is left unresolved.
 */
export async function resolveUsers(
  account: AccountConfig,
  userNames: string[],
): Promise<UserCache> {
  const cache = readConfig<UserCache>(USER_CACHE) ?? {};
  const missing = [...new Set(userNames)].filter((u) => u.startsWith("users/") && !cache[u]);

  if (missing.length) {
    try {
      const http = new HttpClient({
        baseUrl: PEOPLE_BASE_URL,
        headers: { Authorization: `Bearer ${await token(account)}` },
      });
      for (let i = 0; i < missing.length; i += 50) {
        const batch = missing.slice(i, i + 50);
        const qs = new URLSearchParams({ personFields: "names,emailAddresses" });
        for (const u of batch) qs.append("resourceNames", u.replace(/^users\//, "people/"));
        const res = await http.get<{ responses?: { person?: Person; requestedResourceName?: string }[] }>(
          `/people:batchGet?${qs}`,
        );
        for (const r of res.responses ?? []) {
          const p = r.person;
          const id = (r.requestedResourceName ?? p?.resourceName ?? "").replace(/^people\//, "users/");
          const name = p?.names?.[0]?.displayName;
          if (id && name) cache[id] = { name, email: p?.emailAddresses?.[0]?.value };
        }
      }
      writeConfig(USER_CACHE, cache);
    } catch {
      // Leave unresolved; callers fall back to the raw id.
    }
  }
  return cache;
}

export function senderLabel(user: ChatUser, cache: UserCache): string {
  if (user.displayName) return user.displayName;
  return cache[user.name]?.name ?? user.name;
}

/** Label for a space: its display name, or the other participant(s) for DMs/group chats. */
export async function spaceLabels(
  account: AccountConfig,
  spaces: ChatSpace[],
): Promise<Map<string, string>> {
  const labels = new Map<string, string>();
  const unnamed = spaces.filter((s) => !s.displayName);
  const members = await Promise.all(
    unnamed.map((s) => listMembers(account, s.name).catch(() => [] as ChatUser[])),
  );
  const cache = await resolveUsers(account, unnamedUsers(members.flat()));

  for (const s of spaces) {
    if (s.displayName) labels.set(s.name, s.displayName);
  }
  unnamed.forEach((s, i) => {
    const me = account.email.toLowerCase();
    const others = members[i]!
      .filter((m) => (m.email ?? cache[m.name]?.email)?.toLowerCase() !== me)
      .map((m) => senderLabel(m, cache));
    labels.set(s.name, others.length ? others.join(", ") : "(direct message)");
  });
  return labels;
}

/** Users the Chat API returned without a display name (only these need a People lookup). */
export function unnamedUsers(users: ChatUser[]): string[] {
  return users.filter((u) => !u.displayName).map((u) => u.name);
}

const CARD_TEXT_KEYS = new Set(["title", "subtitle", "text", "topLabel", "bottomLabel", "content"]);

/** Plain-text rendering of a bot message's cards (legacy `cards` and `cardsV2`). */
export function cardText(message: Pick<ChatMessage, "cards" | "cardsV2">): string {
  const parts: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    for (const [k, v] of Object.entries(node)) {
      if (typeof v === "string" && CARD_TEXT_KEYS.has(k)) parts.push(v);
      else walk(v);
    }
  };
  walk([...(message.cards ?? []), ...(message.cardsV2 ?? [])]);
  return parts
    .map((t) =>
      t
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<[^>]+>/g, "")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .trim(),
    )
    .filter(Boolean)
    .join("\n");
}
