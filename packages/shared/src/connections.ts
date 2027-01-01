/** In the order that people see: what an assistant is for comes first, rare actions come last. */
export const permissions = {
  library: 'Read stacks and cards',
  submit: 'Submit drafts',
  create: 'Add cards directly',
  edit: 'Edit cards',
  trash: 'Move items to Trash',
  undo: 'Undo changes and restore from Trash',
  newStack: 'Create stacks',
  organize: 'Rename, recolor or reorder stacks',
  move: 'Move cards',
  pause: 'Pause or resume cards',
  images: 'Attach images',
  manageDrafts: 'Edit or discard submitted drafts',
  otherDrafts: 'Access drafts from other sources',
  progress: 'Read progress and review history',
  history: 'Read History',
  practice: 'Free Practice',
  rate: 'Submit review ratings',
  automatic: 'Grade answers automatically',
  presets: 'Change study options',
  import: 'Import cards',
  export: 'Export stacks',
};
export type Permission = keyof typeof permissions;
export const permissionKeys = Object.keys(permissions) as Permission[];
export const permissionLevels = ['off', 'ask', 'allow'] as const;
export type PermissionLevel = (typeof permissionLevels)[number];
export type Policy = {
  rights: Record<Permission, PermissionLevel>;
};
export const defaultPolicy: Policy = {
  rights: {
    library: 'allow',
    progress: 'allow',
    history: 'off',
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
/** One line of a change that opened in History, for example "Before" and the old text. */
export interface ActivityPart {
  label: string;
  value: string;
}
export type ActivityIcon =
  | 'study' | 'add' | 'edit' | 'move' | 'pause' | 'resume' | 'trash' | 'restore' | 'options' | 'stack' | 'drafts' | 'image';
/** One line in History. The member's own changes have an empty connectionId. */
export interface Activity {
  id: string;
  connectionId: string;
  name: string;
  summary: string;
  icon: ActivityIcon;
  parts: ActivityPart[];
  time: number;
  undoable: boolean;
  undone: boolean;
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
  /** The rating that the assistant suggests, 1 to 4. */
  suggested?: number;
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
    }
  | { kind: 'images'; images: { front: string; side: 'front' | 'back'; url: string; replaces: boolean }[] };
export type ApprovalReview = Approval & { userId: string; domain: string; preview?: ApprovalPreview };
export const approvalPath = (id: string) => '/approve?approval=' + encodeURIComponent(id);
