import { supportsBadge, type useNotifications } from '../lib/notifications';
import { Reveal } from './Field';

export type DeviceNotifications = ReturnType<typeof useNotifications>;

export function Notifications({ device }: { device: DeviceNotifications }) {
  const { enabled, settings, change, busy, problem, supported } = device;
  function toggle(key: 'device' | 'study' | 'drafts' | 'approvals' | 'badge', label: string, detail?: string) {
    const on = key === 'device' ? enabled : settings[key];
    const id = 'notify-' + key;
    return (
      <div className="notification-row">
        <div>
          <label htmlFor={id} className="cursor-pointer">
            {label}
          </label>
          {detail && (
            <p className="draft-status mt-0.5 font-normal" id={id + '-detail'}>
              {detail}
            </p>
          )}
        </div>
        <button
          id={id}
          type="button"
          className={on ? 'switch on' : 'switch'}
          role="switch"
          aria-checked={on}
          aria-describedby={detail ? id + '-detail' : undefined}
          disabled={!supported || busy}
          onClick={() => void change(key === 'device' ? (enabled ? null : settings) : { ...settings, [key]: !on })}
        />
      </div>
    );
  }
  const time = (value: string) => {
    if (value && value !== settings.time) void change({ ...settings, time: value });
  };
  return (
    <section className="settings-section" id="settings-notifications">
      <h2 className="text-[12px] font-bold uppercase tracking-wider px-1.5 pb-2" style={{ color: 'var(--ink-3)' }}>
        Notifications
      </h2>
      <div className="lib-settings overflow-hidden">
        {toggle('device', 'Allow on This Device')}
        {problem && (
          <p className="draft-status px-4 pb-3" role="status">
            {problem}
          </p>
        )}
        <Reveal open={enabled}>
          {toggle('study', 'Daily Reminder', 'Only when you have cards due.')}
          <Reveal open={enabled && settings.study}>
            <div className="notification-row">
              <label htmlFor="notification-time">Time</label>
              <input
                id="notification-time"
                className="t-input setting-control"
                type="time"
                required
                aria-label="Reminder time"
                value={settings.time}
                onChange={(e) => time(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                }}
              />
            </div>
          </Reveal>
          {toggle('drafts', 'Drafts Ready')}
          {toggle('approvals', 'Approval Requests', 'Only if you can’t approve in chat.')}
          {supportsBadge() && toggle('badge', 'App Icon Badge', 'Counts cards due today.')}
        </Reveal>
      </div>
    </section>
  );
}
