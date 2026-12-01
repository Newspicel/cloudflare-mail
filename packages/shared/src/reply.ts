import type { MessageDirection } from "@cfmail/db/enums";
import type { AddressObject } from "./schemas.ts";

export interface ReplySource {
  direction: MessageDirection;
  fromName: string | null;
  fromAddr: string;
  toAddrs: AddressObject[];
  ccAddrs: AddressObject[] | null;
  replyToAddrs?: AddressObject[] | null;
}

/**
 * Who a reply goes to (RFC 5322 §3.6.3). Inbound: the Reply-To addresses when
 * the message had them, else its sender. Our own outbound: whoever it was
 * addressed to. `others` is the rest of the room for reply-all (the sender
 * included when Reply-To redirected the reply); callers drop their own
 * addresses and duplicates.
 */
export function replyAddresses(m: ReplySource): { to: AddressObject[]; others: AddressObject[] } {
  if (m.direction === "out") return { to: m.toAddrs, others: m.ccAddrs ?? [] };
  const from = { name: m.fromName ?? undefined, address: m.fromAddr };
  const replyTo = m.replyToAddrs?.length ? m.replyToAddrs : null;
  return {
    to: replyTo ?? [from],
    others: [...(replyTo ? [from] : []), ...m.toAddrs, ...(m.ccAddrs ?? [])],
  };
}
