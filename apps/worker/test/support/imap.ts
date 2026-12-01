/* eslint-disable no-await-in-loop -- protocol conversations are sequential */
import { appPassword } from "@cfmail/db/schema";
import { expect } from "vitest";
import { hashAppPassword } from "../../src/app-passwords.ts";
import { ImapSession } from "../../src/imap/session.ts";
import { db, e } from "./app.ts";
import { MAILBOX_ID } from "./seed.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
export const IMAP_ADDRESS = "team@example.com";
export const IMAP_PASSWORD = "abcde-fghjk-mnpqr-stuvw";

// A scripted IMAP client over an in-memory socket pair.
export class ImapClient {
  private readonly toServer: WritableStreamDefaultWriter<Uint8Array>;
  private readonly fromServer: ReadableStreamDefaultReader<Uint8Array>;
  private buf = "";
  private n = 0;
  readonly done: Promise<void>;

  constructor() {
    const c2s = new TransformStream<Uint8Array, Uint8Array>();
    const s2c = new TransformStream<Uint8Array, Uint8Array>();
    this.toServer = c2s.writable.getWriter();
    this.fromServer = s2c.readable.getReader();
    const session = new ImapSession(
      { readable: c2s.readable, writable: s2c.writable, close: () => {} },
      e,
      db(),
      "127.0.0.1",
    );
    this.done = session.run();
  }

  async write(s: string): Promise<void> {
    await this.toServer.write(enc.encode(s));
  }

  // Read until a line satisfies `until`; returns every line seen.
  async readUntil(until: (line: string) => boolean, timeoutMs = 5000): Promise<string[]> {
    const lines: string[] = [];
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const nl = this.buf.indexOf("\r\n");
      if (nl !== -1) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 2);
        lines.push(line);
        if (until(line)) return lines;
        continue;
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timeout; got:\n${lines.join("\n")}\n<buf>${this.buf}`);
      const timer = new Promise<null>((r) => setTimeout(() => r(null), left));
      const res = await Promise.race([this.fromServer.read(), timer]);
      if (res === null) throw new Error(`timeout; got:\n${lines.join("\n")}`);
      if (res.done) throw new Error(`closed; got:\n${lines.join("\n")}`);
      this.buf += dec.decode(res.value, { stream: true });
    }
  }

  greeting(): Promise<string[]> {
    return this.readUntil((l) => l.startsWith("* OK"));
  }

  // Send a command and collect everything up to its tagged reply.
  async cmd(line: string): Promise<{ tag: string; lines: string[]; status: string; last: string }> {
    const tag = `A${++this.n}`;
    await this.write(`${tag} ${line}\r\n`);
    const lines = await this.readUntil((l) => l.startsWith(`${tag} `));
    const last = lines[lines.length - 1]!;
    return { tag, lines, status: last.split(" ")[1]!, last };
  }

  async ok(line: string): Promise<string[]> {
    const r = await this.cmd(line);
    expect(r.last, r.lines.join("\n")).toMatch(new RegExp(`^${r.tag} OK`));
    return r.lines;
  }

  async login(user = IMAP_ADDRESS, pass = IMAP_PASSWORD): Promise<void> {
    await this.greeting();
    await this.ok(`LOGIN "${user}" "${pass}"`);
  }

  // Signal EOF and drop the response side: the server's read loop ends, so the
  // session tears itself down. Sending LOGOUT here would block forever once the
  // session has already exited (nothing drains the pipe).
  async close(): Promise<void> {
    await this.toServer.close().catch(() => undefined);
    await this.fromServer.cancel().catch(() => undefined);
    await this.done;
  }
}

export async function issueAppPassword(
  userId: string,
  password = IMAP_PASSWORD,
  mailboxId = MAILBOX_ID,
): Promise<void> {
  await db()
    .insert(appPassword)
    .values({
      id: crypto.randomUUID(),
      userId,
      mailboxId,
      name: "test",
      hash: await hashAppPassword(password),
    });
}
