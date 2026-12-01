import * as openpgp from "openpgp";
import { beforeAll, describe, expect, it } from "vitest";
import {
  buildEncryptedMime,
  buildSignedMime,
  canEncryptTo,
  decryptVerify,
  detectPgp,
  extractPublicKeyBlock,
  generateKeypair,
  importMasterKey,
  importPrivateKey,
  type MailboxKeyMaterial,
  type PgpHeaders,
  readPublicKeyInfo,
  readPublicKeyInfosBinary,
  unwrapSecret,
  wrapSecret,
} from "../src/mail/pgp.ts";

// A random 32-byte master secret, base64-encoded (as stored in system_config).
function masterSecret(): string {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  let bin = "";
  for (const x of raw) bin += String.fromCharCode(x);
  return btoa(bin);
}

// Decode every base64 body chunk in a MIME entity and concatenate the text, so
// tests can assert on the plaintext that buildContentEntity wrapped in base64.
function decodeBase64Body(entity: string): string {
  let out = "";
  for (const block of entity.split(/Content-Transfer-Encoding: base64\r?\n\r?\n/).slice(1)) {
    const b64 = block.split(/\r?\n--/)[0]!.replace(/\r?\n/g, "");
    try {
      out += new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
    } catch {
      // skip non-decodable trailing markers
    }
  }
  return out;
}

// Keypair generation is the slow part; share one across the suite.
let alice: MailboxKeyMaterial;
let bob: MailboxKeyMaterial;

beforeAll(async () => {
  [alice, bob] = await Promise.all([
    generateKeypair("Alice", "alice@example.com"),
    generateKeypair("", "bob@example.com"),
  ]);
}, 30_000);

function headers(overrides: Partial<PgpHeaders> = {}): PgpHeaders {
  return {
    from: { name: "Alice", address: "alice@example.com" },
    to: [{ address: "bob@example.com" }],
    subject: "Hello",
    messageId: "<msg-1@example.com>",
    date: new Date("2026-01-02T03:04:05Z"),
    ...overrides,
  };
}

describe("master key wrapping", () => {
  it("round-trips a secret through wrap/unwrap", async () => {
    const key = await importMasterKey(masterSecret());
    const wrapped = await wrapSecret(key, "super-secret-passphrase");
    expect(wrapped).toMatch(/^[^.]+\.[^.]+$/);
    expect(wrapped).not.toContain("super-secret-passphrase");
    expect(await unwrapSecret(key, wrapped)).toBe("super-secret-passphrase");
  });

  it("uses a fresh IV each time so ciphertexts differ", async () => {
    const key = await importMasterKey(masterSecret());
    const a = await wrapSecret(key, "same");
    const b = await wrapSecret(key, "same");
    expect(a).not.toBe(b);
    expect(await unwrapSecret(key, a)).toBe("same");
    expect(await unwrapSecret(key, b)).toBe("same");
  });

  it("preserves unicode payloads", async () => {
    const key = await importMasterKey(masterSecret());
    const wrapped = await wrapSecret(key, "schlüssel — 🔑");
    expect(await unwrapSecret(key, wrapped)).toBe("schlüssel — 🔑");
  });

  it("rejects a malformed wrapped blob", async () => {
    const key = await importMasterKey(masterSecret());
    await expect(unwrapSecret(key, "not-a-blob")).rejects.toThrow("malformed wrapped secret");
  });

  it("fails to unwrap under a different master key", async () => {
    const k1 = await importMasterKey(masterSecret());
    const k2 = await importMasterKey(masterSecret());
    const wrapped = await wrapSecret(k1, "secret");
    await expect(unwrapSecret(k2, wrapped)).rejects.toThrow();
  });
});

describe("generateKeypair", () => {
  it("produces an armored, passphrase-protected keypair with a fingerprint", () => {
    expect(alice.privateArmored).toContain("BEGIN PGP PRIVATE KEY BLOCK");
    expect(alice.publicArmored).toContain("BEGIN PGP PUBLIC KEY BLOCK");
    expect(alice.fingerprint).toMatch(/^[0-9a-f]{40}$/);
    expect(alice.passphrase.length).toBeGreaterThan(0);
  });

  it("encrypts the private key under the generated passphrase", async () => {
    const priv = await openpgp.readPrivateKey({ armoredKey: alice.privateArmored });
    expect(priv.isDecrypted()).toBe(false);
    const unlocked = await openpgp.decryptKey({ privateKey: priv, passphrase: alice.passphrase });
    expect(unlocked.isDecrypted()).toBe(true);
  });

  it("falls back to the email as the user-id name when none is given", async () => {
    const info = await readPublicKeyInfo(bob.publicArmored);
    expect(info.emails).toContain("bob@example.com");
  });
});

describe("importPrivateKey", () => {
  it("normalises a decrypted key under a fresh passphrase", async () => {
    const { privateKey } = await openpgp.generateKey({
      type: "curve25519",
      userIDs: [{ name: "Carol", email: "carol@example.com" }],
      format: "armored",
    });
    const material = await importPrivateKey(privateKey);
    expect(material.passphrase.length).toBeGreaterThan(0);
    const reread = await openpgp.readPrivateKey({ armoredKey: material.privateArmored });
    expect(reread.isDecrypted()).toBe(false);
    await expect(
      openpgp.decryptKey({ privateKey: reread, passphrase: material.passphrase }),
    ).resolves.toBeDefined();
    expect(material.publicArmored).toContain("BEGIN PGP PUBLIC KEY BLOCK");
  });

  it("decrypts a passphrase-protected key before re-wrapping", async () => {
    const { privateKey } = await openpgp.generateKey({
      type: "curve25519",
      userIDs: [{ name: "Dave", email: "dave@example.com" }],
      passphrase: "original-pass",
      format: "armored",
    });
    const material = await importPrivateKey(privateKey, "original-pass");
    expect(material.passphrase).not.toBe("original-pass");
    expect(material.fingerprint).toMatch(/^[0-9a-f]{40}$/);
  });

  it("rejects a passphrase-protected key when no passphrase is supplied", async () => {
    const { privateKey } = await openpgp.generateKey({
      type: "curve25519",
      userIDs: [{ name: "Eve", email: "eve@example.com" }],
      passphrase: "locked",
      format: "armored",
    });
    await expect(importPrivateKey(privateKey)).rejects.toThrow("passphrase-protected");
  });
});

describe("readPublicKeyInfo", () => {
  it("extracts emails, fingerprint, and expiry", async () => {
    const info = await readPublicKeyInfo(alice.publicArmored);
    expect(info.fingerprint).toBe(alice.fingerprint);
    expect(info.emails).toEqual(["alice@example.com"]);
    expect(info.expiresAt).toBeNull(); // generated keys never expire
    expect(info.publicArmored).toContain("BEGIN PGP PUBLIC KEY BLOCK");
  });

  it("rejects a private key", async () => {
    await expect(readPublicKeyInfo(alice.privateArmored)).rejects.toThrow("expected a public key");
  });

  it("reads every key of a binary (dearmored) keyring", async () => {
    const [a, b] = await Promise.all(
      [alice, bob].map((k) => openpgp.readKey({ armoredKey: k.publicArmored })),
    );
    const ring = new Uint8Array([...a!.write(), ...b!.write()]);
    const infos = await readPublicKeyInfosBinary(ring);
    expect(infos.map((i) => i.fingerprint)).toEqual([alice.fingerprint, bob.fingerprint]);
    expect(infos[0]!.emails).toEqual(["alice@example.com"]);
  });
});

describe("canEncryptTo", () => {
  it("accepts a valid key", async () => {
    expect(await canEncryptTo(alice.publicArmored)).toBe(true);
  });

  it("rejects an expired key and garbage", async () => {
    const { publicKey } = await openpgp.generateKey({
      type: "curve25519",
      userIDs: [{ email: "old@example.com" }],
      date: new Date(Date.now() - 86_400_000),
      keyExpirationTime: 60,
      format: "armored",
    });
    expect(await canEncryptTo(publicKey)).toBe(false);
    expect(await canEncryptTo("not a key")).toBe(false);
  });
});

describe("detectPgp", () => {
  it("detects PGP/MIME encrypted", () => {
    const raw = [
      'Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="b"',
      "",
      "--b",
      "Content-Type: application/pgp-encrypted",
      "",
      "Version: 1",
      "--b--",
    ].join("\r\n");
    expect(detectPgp(raw)).toEqual({ encrypted: true, signed: false, mime: true });
  });

  it("detects PGP/MIME signed", () => {
    const raw = [
      'Content-Type: multipart/signed; protocol="application/pgp-signature"; boundary="b"',
      "",
      "--b--",
    ].join("\r\n");
    expect(detectPgp(raw)).toEqual({ encrypted: false, signed: true, mime: true });
  });

  it("detects inline encrypted PGP at the start of the text body", () => {
    const text = "\n-----BEGIN PGP MESSAGE-----\nx\n-----END PGP MESSAGE-----";
    expect(detectPgp(`Content-Type: text/plain\r\n\r\n${text}`, text)).toEqual({
      encrypted: true,
      signed: false,
      mime: false,
    });
  });

  it("detects inline signed PGP", () => {
    const text = "-----BEGIN PGP SIGNED MESSAGE-----\nHash: SHA256\n\nhi";
    expect(detectPgp("Content-Type: text/plain\r\n\r\n", text)).toEqual({
      encrypted: false,
      signed: true,
      mime: false,
    });
  });

  it("ignores armor that is quoted, forwarded, or only in the raw bytes", () => {
    const armor = "-----BEGIN PGP MESSAGE-----\nx\n-----END PGP MESSAGE-----";
    const none = { encrypted: false, signed: false, mime: false };
    const raw = `Content-Type: text/plain\r\n\r\n${armor}`;
    expect(detectPgp(raw, `Thanks!\n\n> ${armor.replace(/\n/g, "\n> ")}`)).toEqual(none);
    expect(detectPgp(raw, `FYI, see below.\n\n${armor}`)).toEqual(none);
    expect(detectPgp(raw)).toEqual(none);
  });

  it("returns all-false for plain mail", () => {
    expect(detectPgp("Content-Type: text/plain\r\n\r\nhello")).toEqual({
      encrypted: false,
      signed: false,
      mime: false,
    });
  });
});

describe("extractPublicKeyBlock", () => {
  it("pulls an armored public key out of raw text", () => {
    const raw = `Some preamble\r\n${alice.publicArmored}\r\ntrailing`;
    const block = extractPublicKeyBlock(raw);
    expect(block).toContain("BEGIN PGP PUBLIC KEY BLOCK");
    expect(block).toContain("END PGP PUBLIC KEY BLOCK");
  });

  it("returns null when there is no key block", () => {
    expect(extractPublicKeyBlock("just text")).toBeNull();
  });
});

describe("buildSignedMime + decryptVerify", () => {
  it("produces a verifiable multipart/signed message", async () => {
    const mime = await buildSignedMime(
      headers(),
      { text: "Signed hello" },
      alice.privateArmored,
      alice.passphrase,
    );
    expect(mime).toContain("multipart/signed");
    expect(mime).toContain('protocol="application/pgp-signature"');
    expect(mime).toContain("BEGIN PGP SIGNATURE");
    expect(detectPgp(mime)).toMatchObject({ signed: true, mime: true });

    const res = await decryptVerify({
      rawText: mime,
      privArmored: alice.privateArmored,
      passphrase: alice.passphrase,
      senderPublicKey: alice.publicArmored,
    });
    expect(res).toMatchObject({ encrypted: false, signed: true, verify: "good" });
    expect(res.signedBy).toBeTruthy();
  });

  it("reports unknown when the sender key is absent", async () => {
    const mime = await buildSignedMime(
      headers(),
      { text: "Signed hello" },
      alice.privateArmored,
      alice.passphrase,
    );
    const res = await decryptVerify({
      rawText: mime,
      privArmored: alice.privateArmored,
      passphrase: alice.passphrase,
    });
    expect(res).toMatchObject({ signed: true, verify: "unknown", signedBy: null });
  });

  it("reports unknown, not bad, for a signature by a key we don't hold", async () => {
    const mime = await buildSignedMime(
      headers(),
      { text: "Signed hello" },
      alice.privateArmored,
      alice.passphrase,
    );
    const res = await decryptVerify({
      rawText: mime,
      privArmored: alice.privateArmored,
      passphrase: alice.passphrase,
      senderPublicKey: bob.publicArmored,
    });
    expect(res).toMatchObject({ signed: true, verify: "unknown" });
    expect(res.signedBy).toBeTruthy();
  });

  it("reports bad when the signed content was altered", async () => {
    const mime = await buildSignedMime(
      headers(),
      { text: "Signed hello" },
      alice.privateArmored,
      alice.passphrase,
    );
    const tampered = mime.replace(btoa("Signed hello"), btoa("Signed jello"));
    expect(tampered).not.toBe(mime);
    const res = await decryptVerify({
      rawText: tampered,
      privArmored: alice.privateArmored,
      passphrase: alice.passphrase,
      senderPublicKey: alice.publicArmored,
    });
    expect(res).toMatchObject({ signed: true, verify: "bad" });
  });

  it("skips a non-empty preamble before the signed part", async () => {
    const mime = await buildSignedMime(
      headers(),
      { text: "Signed hello" },
      alice.privateArmored,
      alice.passphrase,
    );
    const withPreamble = mime.replace(
      /\r\n\r\n--/,
      "\r\n\r\nThis is an OpenPGP/MIME signed message (RFC 4880 and 3156)\r\n--",
    );
    const res = await decryptVerify({
      rawText: withPreamble,
      privArmored: alice.privateArmored,
      passphrase: alice.passphrase,
      senderPublicKey: alice.publicArmored,
    });
    expect(res).toMatchObject({ signed: true, verify: "good" });
  });
});

describe("inline PGP", () => {
  it("verifies a cleartext-signed text body", async () => {
    const priv = await openpgp.decryptKey({
      privateKey: await openpgp.readPrivateKey({ armoredKey: alice.privateArmored }),
      passphrase: alice.passphrase,
    });
    const text = await openpgp.sign({
      message: await openpgp.createCleartextMessage({ text: "Announcement: grüße\nline two" }),
      signingKeys: [priv],
    });
    const raw =
      "Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n=3D";
    const good = await decryptVerify({
      rawText: raw,
      text,
      privArmored: alice.privateArmored,
      passphrase: alice.passphrase,
      senderPublicKey: alice.publicArmored,
    });
    expect(good).toMatchObject({ encrypted: false, signed: true, verify: "good" });

    const bad = await decryptVerify({
      rawText: raw,
      text: text.replace("line two", "line 2"),
      privArmored: alice.privateArmored,
      passphrase: alice.passphrase,
      senderPublicKey: alice.publicArmored,
    });
    expect(bad).toMatchObject({ signed: true, verify: "bad" });
  });

  it("reads a failure over a recoded or flowed text part as unknown, not forged", async () => {
    const priv = await openpgp.decryptKey({
      privateKey: await openpgp.readPrivateKey({ armoredKey: alice.privateArmored }),
      passphrase: alice.passphrase,
    });
    const text = await openpgp.sign({
      message: await openpgp.createCleartextMessage({ text: "Grüße\nline two" }),
      signingKeys: [priv],
    });
    const types = [
      "text/plain; charset=iso-8859-1",
      'multipart/alternative; boundary="b"',
      "text/plain; charset=utf-8; format=flowed",
    ];
    const results = await Promise.all(
      types.map((ct) => {
        const part = ct.startsWith("multipart")
          ? '\r\n--b\r\nContent-Type: text/plain; charset="ISO-8859-1"\r\n\r\nx\r\n--b--\r\n'
          : "x";
        return decryptVerify({
          rawText: `Content-Type: ${ct}\r\n\r\n${part}`,
          text: text.replace("line two", "line 2"),
          privArmored: alice.privateArmored,
          passphrase: alice.passphrase,
          senderPublicKey: alice.publicArmored,
        });
      }),
    );
    for (const res of results) expect(res).toMatchObject({ signed: true, verify: "unknown" });
  });

  it("splices the plaintext into the text body in place of the armored block", async () => {
    const armored = await openpgp.encrypt({
      message: await openpgp.createMessage({ text: "secret plan" }),
      encryptionKeys: await openpgp.readKey({ armoredKey: alice.publicArmored }),
    });
    const text = `${(armored as string).trimEnd()}\n-- \nlist footer\n`;
    const res = await decryptVerify({
      rawText: "Content-Type: text/plain\r\n\r\n",
      text,
      privArmored: alice.privateArmored,
      passphrase: alice.passphrase,
    });
    expect(res).toMatchObject({ encrypted: true, decryptedMime: false });
    expect(res.decryptedRaw).toBe("secret plan\n-- \nlist footer\n");
  });
});

describe("buildEncryptedMime + decryptVerify", () => {
  it("round-trips an encrypted+signed message", async () => {
    const mime = await buildEncryptedMime(
      headers(),
      { text: "Top secret", html: "<p>Top secret</p>" },
      alice.privateArmored,
      alice.passphrase,
      [alice.publicArmored],
    );
    expect(mime).toContain("multipart/encrypted");
    expect(mime).toContain("Version: 1");
    expect(mime).toContain("BEGIN PGP MESSAGE");
    expect(detectPgp(mime)).toMatchObject({ encrypted: true, mime: true });

    const res = await decryptVerify({
      rawText: mime,
      privArmored: alice.privateArmored,
      passphrase: alice.passphrase,
      senderPublicKey: alice.publicArmored,
    });
    expect(res).toMatchObject({
      encrypted: true,
      signed: true,
      verify: "good",
      decryptedMime: true,
    });
    // The decrypted payload is a full MIME entity (base64-encoded bodies).
    expect(res.decryptedRaw).toContain("multipart/alternative");
    expect(decodeBase64Body(res.decryptedRaw!)).toContain("Top secret");
  });

  it("decrypts but cannot verify without the sender key", async () => {
    const mime = await buildEncryptedMime(
      headers(),
      { text: "Top secret" },
      alice.privateArmored,
      alice.passphrase,
      [alice.publicArmored],
    );
    const res = await decryptVerify({
      rawText: mime,
      privArmored: alice.privateArmored,
      passphrase: alice.passphrase,
    });
    expect(res).toMatchObject({ encrypted: true, signed: true, verify: "unknown" });
    expect(decodeBase64Body(res.decryptedRaw!)).toContain("Top secret");
  });

  it("fails gracefully when decrypting with the wrong private key", async () => {
    const mime = await buildEncryptedMime(
      headers(),
      { text: "for alice only" },
      alice.privateArmored,
      alice.passphrase,
      [alice.publicArmored],
    );
    const res = await decryptVerify({
      rawText: mime,
      privArmored: bob.privateArmored,
      passphrase: bob.passphrase,
      senderPublicKey: alice.publicArmored,
    });
    expect(res).toMatchObject({ encrypted: true, decryptedRaw: null, verify: "unknown" });
  });

  it("encrypts to multiple recipients", async () => {
    const mime = await buildEncryptedMime(
      headers({ to: [{ address: "bob@example.com" }] }),
      { text: "shared" },
      alice.privateArmored,
      alice.passphrase,
      [alice.publicArmored, bob.publicArmored],
    );
    const res = await decryptVerify({
      rawText: mime,
      privArmored: bob.privateArmored,
      passphrase: bob.passphrase,
      senderPublicKey: alice.publicArmored,
    });
    expect(res).toMatchObject({ encrypted: true, verify: "good" });
    expect(decodeBase64Body(res.decryptedRaw!)).toContain("shared");
  });
});

describe("decryptVerify on non-PGP mail", () => {
  it("returns an all-null result", async () => {
    const res = await decryptVerify({
      rawText: "Content-Type: text/plain\r\n\r\nplain body",
      privArmored: alice.privateArmored,
      passphrase: alice.passphrase,
    });
    expect(res).toEqual({
      encrypted: false,
      signed: false,
      verify: null,
      signedBy: null,
      decryptedRaw: null,
      decryptedMime: false,
    });
  });

  it("fails closed on an encrypted shape with no armored payload", async () => {
    const raw = [
      'Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="b"',
      "",
      "--b",
      "Content-Type: application/pgp-encrypted",
      "",
      "Version: 1",
      "--b--",
    ].join("\r\n");
    const res = await decryptVerify({
      rawText: raw,
      privArmored: alice.privateArmored,
      passphrase: alice.passphrase,
    });
    expect(res).toMatchObject({ encrypted: true, decryptedRaw: null, verify: "unknown" });
  });
});
