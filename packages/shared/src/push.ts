import type { NotifyLevel } from "@cfmail/db/enums";

export interface NotifyTiers {
  high: NotifyLevel;
  normal: NotifyLevel;
  low: NotifyLevel;
}

// What an iOS device (APNs) gets for a mailbox the user never configured. A
// saved mailbox_notify row, all-none included, is honoured exactly; Web Push
// treats a missing row as off.
export const APNS_DEFAULT_TIERS: Readonly<NotifyTiers> = {
  high: "important",
  normal: "normal",
  low: "none",
};
