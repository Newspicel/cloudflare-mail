// What one sent message may carry (mail/send.ts). Base64 grows files by a
// third, so 18 MiB of attachments keeps the message under the 25 MiB a mail may
// be; a single file may use the whole allowance.
export const ATTACHMENT_LIMITS = {
  maxCount: 20,
  maxFileBytes: 18 * 1024 * 1024,
  maxTotalBytes: 18 * 1024 * 1024,
} as const;
