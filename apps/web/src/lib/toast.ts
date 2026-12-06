/** A key in a toast, such as Undo. */
export interface ToastAction {
  label: string;
  run: () => void;
}

export type ToastTone = 'info' | 'success' | 'error';

/** Shows a short message at the bottom of the screen. With an action, the toast stays longer. */
export type ShowToast = (msg: string, tone?: ToastTone, action?: ToastAction) => void;
