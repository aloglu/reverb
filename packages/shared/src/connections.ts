import { z } from 'zod';

export const permissions = {
  library: 'Read stacks and cards',
  progress: 'Read progress and review history',
  submit: 'Submit drafts',
  manageDrafts: 'Edit or discard submitted drafts',
  otherDrafts: 'Access drafts from other sources',
  create: 'Add cards directly',
  edit: 'Edit cards',
  move: 'Move cards',
  pause: 'Pause or resume cards',
  newStack: 'Create stacks',
  organize: 'Rename, recolor or reorder stacks',
  trash: 'Move items to Trash',
  practice: 'Free Practice',
  rate: 'Submit review ratings',
  automatic: 'Grade answers automatically',
  presets: 'Change study options',
  images: 'Attach images',
  import: 'Import cards',
  export: 'Export stacks',
  undo: 'Undo changes and restore from Trash',
};
export type Permission = keyof typeof permissions;
export const permissionKeys = Object.keys(permissions) as Permission[];
export const policySchema = z.object({
  rights: z.record(z.enum(permissionKeys), z.enum(['off', 'ask', 'allow'])),
});
export type Policy = z.infer<typeof policySchema>;
export const defaultPolicy: Policy = {
  rights: {
    library: 'allow',
    progress: 'allow',
    submit: 'allow',
    manageDrafts: 'ask',
    otherDrafts: 'off',
    create: 'off',
    edit: 'ask',
    move: 'ask',
    pause: 'ask',
    newStack: 'allow',
    organize: 'ask',
    trash: 'ask',
    practice: 'allow',
    rate: 'ask',
    automatic: 'off',
    presets: 'ask',
    images: 'ask',
    import: 'ask',
    export: 'ask',
    undo: 'ask',
  },
};
export interface Assistant {
  id: string;
  userId: string;
  clientId: string;
  name: string;
  domain: string;
  createdAt: number;
}
export type AccountPolicy = Policy & { revision: number };
export type Connection = Assistant & AccountPolicy;
export interface Activity {
  id: string;
  connectionId: string;
  name: string;
  summary: string;
  time: number;
  outcome: string;
  undoable: boolean;
}
export interface Approval {
  id: string;
  connectionId: string;
  name: string;
  summary: string;
  details: string;
  expiresAt: number;
  canRemember: boolean;
  rating: boolean;
  form: boolean;
}

// These details are for the signed-in owner only. Never return them as part
// of a tool result, a pending-list summary or an inline form.
export type ApprovalPreview =
  | { kind: 'stack'; stack: string; fronts: string[]; retention: number }
  | {
      kind: 'cards';
      action: 'trash' | 'add' | 'move' | 'pause' | 'resume';
      cards: { stack: string; front: string; back: string; hint: string }[];
      destination?: string;
      retention?: number;
    };
export type ApprovalReview = Approval & { userId: string; domain: string; preview?: ApprovalPreview };
export const approvalPath = (id: string) => '/approve?approval=' + encodeURIComponent(id);
