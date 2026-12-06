import { deviceName } from '@reverb/shared';

/** The name of a passkey made in this browser: its browser and system, such as "Safari on iPad". */
export function thisDevice(): string {
  return deviceName(navigator.userAgent, navigator.maxTouchPoints);
}
