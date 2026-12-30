# Passkeys & Admin Controls

reverb uses Passkeys (WebAuthn) exclusively. There are no passwords and no email server to configure.

## First-Run Admin Setup

When you start reverb with an empty database, the app opens **First-Run Setup**. Enter your display name and the setup code, then register a Passkey. That account becomes the instance admin, and first-run setup locks permanently.

The setup code proves that you run the server, so nobody else can claim a new instance. reverb prints it in the log at each start until there is an admin. To print it again:

```bash
docker exec reverb reverb setup-code
```

The code comes from `REVERB_SECRET`. If you change the secret before setup, the code changes too.

## Staying Signed In

A sign-in lasts 30 days, and each day you use reverb starts the 30 days again. You sign in again only on a device you did not use for 30 days, or after a sign-out or a restore.

## Adding Another Device

1. Sign in on an existing device.
2. Open **Settings → Account** and select **Open** next to **Passkeys**.
3. Click **+ Add Passkey** and register the new Passkey.

You can remove old Passkeys from the same list. reverb asks before it removes one. reverb blocks deleting your last remaining Passkey so you cannot lock yourself out.

## Inviting Members

1. Sign in as the admin.
2. In **Settings → Members**, select **Open**.
3. Click **+ Invite Member** to make a one-time link (valid for 24 hours).
4. Share the link with the new member so they can choose a display name and register their Passkey.

An invite that nobody has used yet shows at the end of the member list. Select **Cancel** next to it to stop its link.

## Account Recovery

Using a recovery link signs out all devices, cancels other recovery links for that account, disconnects its assistants and deletes its [read-only links](read-only-links.md). Connect them again after recovery. Your permission settings stay in place.

### Recovering a Member
In **Settings → Members**, select **Open** next to **Members**, click **Edit** next to the member's name, and click **Make Reset Link**. Send them the one-time link (valid for 1 hour) to register a new Passkey.

### Recovering a Locked-Out Admin
Run the built-in CLI command inside the container:

```bash
docker exec reverb reverb recover-admin
```

The command prints a one-time recovery URL (valid for 1 hour) for the admin account.

## Connected assistants

MCP is off by default. In **Settings → Connections**, the administrator can enable **MCP Server**. When it is on, the administrator can turn off **MCP Access** for an individual member in **Settings → Members → Open → Edit**. Each member signs in with a passkey and grants access to their own stacks. The assistant uses OAuth tokens. It never needs the member's passkey or an AI provider key.

Disabling access revokes the affected connections. Members must connect again after access is enabled. See [permissions, approvals and revocation](mcp.md#permissions-and-approvals) before enabling the service.
