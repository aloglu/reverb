import { z } from 'zod';

export const notificationSettings = z.strictObject({
  study: z.boolean(),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  timeZone: z
    .string()
    .max(100)
    .refine((value) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: value });
        return true;
      } catch {
        return false;
      }
    }),
  drafts: z.boolean(),
  approvals: z.boolean(),
  badge: z.boolean(),
});
export type NotificationSettings = z.infer<typeof notificationSettings>;
