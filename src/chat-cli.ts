import type { Command } from "commander";
import {
  exchangeCode,
  getValidAccessToken,
  loadOAuth2Credentials,
  loadTokens,
  saveTokens,
  type OAuth2Config,
} from "./lib/oauth2.ts";
import { deleteSecret } from "./lib/keychain.ts";
import { HttpClient } from "./lib/http.ts";
import * as out from "./lib/output.ts";
import { error as showError } from "./lib/output.ts";
import { loadAccounts, resolveAccount, type AccountConfig } from "./types.ts";
import {
  CHAT_OAUTH2_CONFIG,
  chatToolName,
  getSpace,
  lastReadTime,
  listMessages,
  listSpaces,
  normalizeThread,
  resolveSpace,
  resolveUsers,
  sendMessage,
  senderLabel,
  spaceLabels,
  cardText,
  unnamedUsers,
  type ChatMessage,
  type ChatSpace,
} from "./providers/gchat.ts";

type OAuthFlow = (
  config: OAuth2Config,
  clientId: string,
  email: string,
  state: string,
) => Promise<{ code: string; redirectUri: string }>;

const GOOGLE = { provider: "google" as const };

function googleAccount(input: string): AccountConfig {
  return resolveAccount(input, GOOGLE);
}

/** Google accounts that have completed `pigeon chat login`. */
async function chatAccounts(): Promise<AccountConfig[]> {
  const accounts = loadAccounts(GOOGLE);
  const authed = await Promise.all(accounts.map(async (a) => !!(await loadTokens(chatToolName(a)))));
  return accounts.filter((_, i) => authed[i]);
}

function fmtTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const SPACE_KIND: Record<string, string> = {
  SPACE: "space",
  GROUP_CHAT: "group",
  DIRECT_MESSAGE: "dm",
};

function shortId(resource: string): string {
  return resource.split("/").pop() ?? resource;
}

function indent(text: string, prefix: string): string {
  return text.split("\n").map((l) => prefix + l).join("\n");
}

async function printMessages(account: AccountConfig, messages: ChatMessage[]): Promise<void> {
  const cache = await resolveUsers(account, unnamedUsers(messages.map((m) => m.sender)));
  let lastThread = "";
  for (const m of messages) {
    const thread = m.thread?.name ?? "";
    const reply = m.threadReply && thread === lastThread;
    const marker = reply ? "  ↳ " : "";
    const head = `${marker}${fmtTime(m.createTime)}  ${senderLabel(m.sender, cache)}`;
    console.log(reply ? head : `\n${head}`);
    const body = m.text?.trim() || cardText(m);
    if (body) console.log(indent(body, reply ? "      " : "    "));
    for (const a of m.attachment ?? []) {
      console.log(`${reply ? "      " : "    "}[attachment: ${a.contentName ?? a.contentType ?? "file"}]`);
    }
    out.info(`${reply ? "      " : "    "}thread ${shortId(thread)}`);
    lastThread = thread;
  }
}

export function registerChatCommands(program: Command, oauthFlow: OAuthFlow): void {
  const chat = program
    .command("chat")
    .description("Google Chat: spaces, DMs and messages (Workspace accounts)")
    .addHelpText("after", `
Details:
  Uses the Google Chat API with your own OAuth app (the same client as Gmail,
  saved by "pigeon auth-setup"). Chat tokens are stored separately from Gmail
  tokens, per account: pigeon-chat-<alias>.

  The Chat API only works for Google Workspace accounts, not @gmail.com.

  One-time Google Cloud setup (same project as the OAuth client):
    1. Enable "Google Chat API" (People API optional: fallback for names).
    2. Google Chat API → Configuration: give the app a name, avatar URL and
       description. Leave interactive features off. The API refuses
       user-auth calls until a Chat app is configured.
    3. If the consent screen is External/Testing, the account must be a test user.

Space references (<space>):
  spaces/AAAA…        Resource name, as printed by "chat spaces"
  AAAA…               Bare space id
  person@company.com  The DM with that person
  "Team Standup"      Display-name match (case-insensitive, must be unique)

Examples:
  pigeon chat login ae
  pigeon chat overview
  pigeon chat spaces ae
  pigeon chat read ae "Team Standup" --limit 50
  pigeon chat read ae colleague@company.com
  pigeon chat send ae "Team Standup" "Running 5 min late"
  pigeon chat send ae AAAA "Done ✅" --thread <thread-id>
`);

  chat
    .command("login <account>")
    .description("Authorize Google Chat for a Google account (OAuth2 in the browser)")
    .action(async (accountInput: string) => {
      try {
        const account = googleAccount(accountInput);
        const creds = await loadOAuth2Credentials("pigeon");
        const { code, redirectUri } = await oauthFlow(
          CHAT_OAUTH2_CONFIG,
          creds.clientId,
          account.email,
          crypto.randomUUID(),
        );
        const tokens = await exchangeCode(
          CHAT_OAUTH2_CONFIG,
          creds.clientId,
          creds.clientSecret,
          redirectUri,
          code,
        );
        await saveTokens(chatToolName(account), tokens);
        out.success(`Google Chat authorized for ${account.email} (tokens saved as ${chatToolName(account)})`);
      } catch (e) {
        showError((e as Error).message);
        process.exit(1);
      }
    });

  chat
    .command("logout <account>")
    .description("Remove the Google Chat tokens for an account (Gmail tokens are kept)")
    .action(async (accountInput: string) => {
      const account = googleAccount(accountInput);
      for (const key of ["access-token", "refresh-token", "expires-at"]) {
        await deleteSecret(chatToolName(account), key);
      }
      out.success(`Google Chat tokens removed for ${account.email}.`);
    });

  chat
    .command("status")
    .description("Show which Google accounts are authorized for Chat")
    .action(async () => {
      const rows = await Promise.all(
        loadAccounts(GOOGLE).map(async (a) => [
          a.alias,
          a.email,
          (await loadTokens(chatToolName(a))) ? "OK" : "MISSING",
        ]),
      );
      out.table(["Alias", "Email", "Chat"], rows);
    });

  chat
    .command("overview")
    .description("Spaces with unread messages, across Chat-authorized accounts")
    .option("--days <n>", "Only consider spaces active in the last N days", "14")
    .action(async (opts: { days: string }) => {
      const accounts = await chatAccounts();
      if (!accounts.length) {
        out.info("No account is authorized for Chat. Run: pigeon chat login <alias>");
        return;
      }
      const cutoff = new Date(Date.now() - parseInt(opts.days, 10) * 86_400_000).toISOString();
      out.heading("Chat Overview");

      for (const account of accounts) {
        out.blank();
        try {
          const recent = (await listSpaces(account)).filter((s) => (s.lastActiveTime ?? "") > cutoff);
          const states = await Promise.all(
            recent.map(async (s) => ({ s, read: await lastReadTime(account, s.name).catch(() => undefined) })),
          );
          const unread = states.filter(({ s, read }) => !read || (s.lastActiveTime ?? "") > read);
          const counts = await Promise.all(
            unread.map(({ s, read }) =>
              listMessages(account, s.name, { since: read, limit: 100 }).then((m) => m.length).catch(() => -1),
            ),
          );
          const labels = await spaceLabels(account, unread.map(({ s }) => s));

          const rows = unread
            .map(({ s }, i) => ({ s, n: counts[i]! }))
            .filter(({ n }) => n !== 0)
            .map(({ s, n }) => [
              n < 0 ? "?" : n >= 100 ? "99+" : String(n),
              SPACE_KIND[s.spaceType] ?? s.spaceType,
              labels.get(s.name) ?? s.name,
              fmtTime(s.lastActiveTime),
              shortId(s.name),
            ]);
          console.log(`[${account.alias}] ${account.email} — ${rows.length} unread space(s)`);
          if (rows.length) {
            out.blank();
            out.table(["Unread", "Kind", "Space", "Last active", "ID"], rows);
          }
        } catch (e) {
          console.log(`[${account.alias}] ERROR: ${(e as Error).message}`);
        }
      }
    });

  chat
    .command("spaces <account>")
    .description("List spaces, group chats and DMs (most recently active first)")
    .option("--limit <n>", "Maximum spaces to show", "30")
    .option("--type <type>", "Filter: space, group or dm")
    .option("--json", "Output raw JSON")
    .action(async (accountInput: string, opts: { limit: string; type?: string; json?: boolean }) => {
      try {
        const account = googleAccount(accountInput);
        let spaces: ChatSpace[] = await listSpaces(account);
        if (opts.type) {
          const want = Object.entries(SPACE_KIND).find(([, v]) => v === opts.type)?.[0];
          if (!want) throw new Error(`Invalid --type "${opts.type}". Use: space, group, dm`);
          spaces = spaces.filter((s) => s.spaceType === want);
        }
        spaces = spaces.slice(0, parseInt(opts.limit, 10));
        if (opts.json) return out.json(spaces);

        const labels = await spaceLabels(account, spaces);
        out.table(
          ["ID", "Kind", "Name", "Last active"],
          spaces.map((s) => [
            shortId(s.name),
            SPACE_KIND[s.spaceType] ?? s.spaceType,
            labels.get(s.name) ?? "",
            fmtTime(s.lastActiveTime),
          ]),
        );
      } catch (e) {
        showError((e as Error).message);
        process.exit(1);
      }
    });

  chat
    .command("read <account> <space>")
    .description("Show recent messages in a space, DM or group chat (oldest first)")
    .option("--limit <n>", "Number of messages", "25")
    .option("--since <date>", "Only messages after this date/time (e.g. 2026-12-01 or 2026-12-01T09:00)")
    .option("--thread <thread>", "Only messages in this thread (id from the output)")
    .option("--json", "Output raw JSON")
    .action(
      async (
        accountInput: string,
        spaceInput: string,
        opts: { limit: string; since?: string; thread?: string; json?: boolean },
      ) => {
        try {
          const account = googleAccount(accountInput);
          const space = await resolveSpace(account, spaceInput);
          let since: string | undefined;
          if (opts.since) {
            const d = new Date(opts.since);
            if (isNaN(d.getTime())) throw new Error(`Invalid --since "${opts.since}"`);
            since = d.toISOString();
          }
          const messages = await listMessages(account, space, {
            limit: parseInt(opts.limit, 10),
            since,
            thread: opts.thread ? normalizeThread(space, opts.thread) : undefined,
          });
          if (opts.json) return out.json(messages);

          const label = await getSpace(account, space)
            .then((s) => spaceLabels(account, [s]))
            .then((labels) => labels.get(space))
            .catch(() => undefined);
          out.heading(`[${account.alias}] ${label ?? space}  (${space})`);
          if (!messages.length) {
            out.blank();
            console.log("  No messages.");
            return;
          }
          await printMessages(account, messages);
        } catch (e) {
          showError((e as Error).message);
          process.exit(1);
        }
      },
    );

  chat
    .command("send <account> <space> <text>")
    .description("Post a message as yourself (optionally as a reply in a thread)")
    .option("--thread <thread>", "Reply in this thread (id from \"chat read\")")
    .action(async (accountInput: string, spaceInput: string, text: string, opts: { thread?: string }) => {
      try {
        const account = googleAccount(accountInput);
        const space = await resolveSpace(account, spaceInput);
        const thread = opts.thread ? normalizeThread(space, opts.thread) : undefined;
        const msg = await sendMessage(account, space, text.replace(/\\n/g, "\n"), thread);
        out.success(`Sent to ${space} (${shortId(msg.name)}, thread ${shortId(msg.thread?.name ?? "")})`);
      } catch (e) {
        showError((e as Error).message);
        process.exit(1);
      }
    });

  chat
    .command("raw <account> <method> <path>")
    .description("Direct Chat API call, path relative to https://chat.googleapis.com/v1")
    .option("--body <json>", "JSON request body")
    .action(async (accountInput: string, method: string, path: string, opts: { body?: string }) => {
      try {
        const account = googleAccount(accountInput);
        const token = await getValidAccessToken(chatToolName(account), CHAT_OAUTH2_CONFIG, "pigeon");
        const http = new HttpClient({
          baseUrl: "https://chat.googleapis.com/v1",
          headers: { Authorization: `Bearer ${token}` },
        });
        const result = await http.request(path.startsWith("/") ? path : `/${path}`, {
          method: method.toUpperCase(),
          body: opts.body ? JSON.parse(opts.body) : undefined,
        });
        out.json(result ?? { ok: true });
      } catch (e) {
        showError((e as Error).message);
        process.exit(1);
      }
    });
}
