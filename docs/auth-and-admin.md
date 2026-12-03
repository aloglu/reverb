# Passkeys & Admin Controls

reverb uses Passkeys (WebAuthn) exclusively. There are no passwords and no email server to configure.

## First-Run Admin Setup

When you start reverb with an empty database, the app opens **First-Run Setup**. Enter your display name and register a Passkey. That account becomes the instance admin, and first-run setup locks permanently.

> **Security note:** Register your admin Passkey right away when bringing a new instance online. Anyone who reaches an uninitialized instance first can claim the admin account.

## Adding Another Device

1. Sign in on an existing device.
2. Open **Settings → Account**.
3. Click **+ Add Passkey** and register the new Passkey.

You can remove old Passkeys from the same list. reverb blocks deleting your last remaining Passkey so you cannot lock yourself out.

## Inviting Members

1. Sign in as the admin.
2. Open **Settings → Members**.
3. Click **+ Invite** to generate a one-time onboarding link (valid for 24 hours).
4. Share the link with the new member so they can choose a display name and register their Passkey.

## Account Recovery

### Recovering a Member
Open **Settings → Members**, click **Edit** next to the member's name, and click **Reset Passkey**. Send them the one-time link (valid for 1 hour) to register a new Passkey.

### Recovering a Locked-Out Admin
Run the built-in CLI command inside the container:

```bash
docker exec reverb reverb recover-admin
```

The command prints a one-time recovery URL (valid for 1 hour) for the admin account.
