import { gmailAppSettings } from "@/lib/gmail/app-settings";
import { PLATFORM_COMPANY_ID, currentCompanyId } from "@/lib/tenant/context";
import { prisma } from "@/lib/prisma";
import { appOrigin } from "@/lib/app-url";
import { decrypt, encrypt } from "./crypto";

/** Read, label, trash and send. Not "full mail" scope, so nothing can be deleted permanently. */
export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.modify";

export const OAUTH_STATE_COOKIE = "gmail-oauth-state";

export interface OAuthClient {
  clientId: string;
  clientSecret: string;
  /** "env" = server secrets, "app" = entered in the Mailbox setup wizard */
  source: "env" | "app";
}

// The settings rarely change; cache them per company so every Gmail call doesn't hit the database
const cached = new Map<string, { client: OAuthClient | null; at: number }>();
const CACHE_MS = 60_000;

/**
 * The Google OAuth client for the current company: the company's own (saved in the Mailbox setup
 * wizard) first, then the server env vars, then the platform's shared one.
 */
export async function getOAuthClient(): Promise<OAuthClient | null> {
  const companyId = await currentCompanyId();
  const hit = cached.get(companyId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.client;
  const row = await gmailAppSettings();
  const own = row && row.companyId !== PLATFORM_COMPANY_ID;
  const fromRow = row ? { clientId: row.clientId, clientSecret: decrypt(row.clientSecretEnc), source: "app" as const } : null;
  const fromEnv =
    process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
      ? { clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET, source: "env" as const }
      : null;
  const client = own ? fromRow : (fromEnv ?? fromRow);
  cached.set(companyId, { client, at: Date.now() });
  return client;
}

/** Call after saving or clearing the settings row */
export function clearOAuthClientCache() {
  cached.clear();
}

/** The Google Cloud project the OAuth client belongs to: the number a client id starts with */
export async function googleProjectNumber() {
  return /^(\d+)-/.exec((await getOAuthClient())?.clientId ?? "")?.[1] ?? null;
}

export async function isGmailConfigured() {
  return !!(await getOAuthClient());
}

async function requireClient() {
  const client = await getOAuthClient();
  if (!client) throw new GmailAuthError("Gmail integration is not configured yet", "not_configured");
  return client;
}

export function redirectUri() {
  return `${appOrigin()}/api/gmail/callback`;
}

/** `scope` other than Gmail asks for that alone (e.g. the Leads sheet), without carrying Gmail access along */
export async function authUrl(state: string, loginHint?: string, scope = GMAIL_SCOPE) {
  const { clientId } = await requireClient();
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri(),
    response_type: "code",
    scope,
    access_type: "offline",
    // Always show the account chooser (any Google account, not only the one signed in to the browser)
    // and consent, so Google returns a refresh token, even on a reconnect
    prompt: "select_account consent",
    include_granted_scopes: scope === GMAIL_SCOPE ? "true" : "false",
    state,
  });
  if (loginHint) params.set("login_hint", loginHint);
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

interface TokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
  error?: string;
  error_description?: string;
}

async function tokenRequest(body: Record<string, string>, client?: Pick<OAuthClient, "clientId" | "clientSecret">): Promise<TokenResponse> {
  const { clientId, clientSecret } = client ?? (await requireClient());
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...body }),
  });
  const json = (await res.json()) as TokenResponse;
  if (!res.ok) throw new GmailAuthError(json.error_description ?? json.error ?? `Token request failed (${res.status})`, json.error);
  return json;
}

export class GmailAuthError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

/** Thrown when the user has no connected mailbox or must reconnect it */
export class GmailNotConnectedError extends Error {}

/**
 * Checks a client id/secret pair with Google before saving it. A made-up authorization code gets
 * "invalid_grant" from a real client and "invalid_client" / "unauthorized_client" from a wrong one.
 */
export async function verifyClient(clientId: string, clientSecret: string): Promise<string | null> {
  try {
    await tokenRequest({ code: "setup-check", grant_type: "authorization_code", redirect_uri: redirectUri() }, { clientId, clientSecret });
    return null;
  } catch (err) {
    if (!(err instanceof GmailAuthError)) return "Could not reach Google to check the keys. Please try again.";
    if (err.code === "invalid_grant") return null;
    if (err.code === "invalid_client") return "Google did not accept this Client ID and Client Secret. Copy both again from the Credentials page.";
    if (err.code === "redirect_uri_mismatch") return `Add ${redirectUri()} as an Authorized redirect URI on the OAuth client.`;
    return err.message;
  }
}

export function exchangeCode(code: string) {
  return tokenRequest({ code, grant_type: "authorization_code", redirect_uri: redirectUri() });
}

/** A new access token from a stored refresh token; throws GmailAuthError "invalid_grant" when access was revoked */
export function refreshAccessToken(refreshToken: string) {
  return tokenRequest({ refresh_token: refreshToken, grant_type: "refresh_token" });
}

/** Google's mailbox address for a fresh access token */
export async function fetchProfileEmail(accessToken: string) {
  const res = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as
      | { error?: { message?: string; details?: { reason?: string }[]; errors?: { reason?: string }[] } }
      | null;
    const reasons = [...(body?.error?.details ?? []), ...(body?.error?.errors ?? [])].map((d) => d.reason);
    console.error("[gmail] profile request failed:", res.status, JSON.stringify(body?.error ?? {}));
    if (reasons.some((r) => r === "SERVICE_DISABLED" || r === "accessNotConfigured")) {
      throw new Error("The Gmail API is not turned on for this Google Cloud project. An admin needs to click Enable on the Gmail API page (setup step 2), wait a minute, then try again.");
    }
    if (reasons.some((r) => r === "insufficientPermissions" || r === "ACCESS_TOKEN_SCOPE_INSUFFICIENT")) {
      throw new Error("Gmail access wasn't allowed. Please connect again and make sure the Gmail permission is ticked before clicking Allow.");
    }
    throw new Error(`Google refused access to Gmail (${res.status}): ${body?.error?.message ?? "unknown reason"}`);
  }
  return ((await res.json()) as { emailAddress: string }).emailAddress;
}

export async function saveAccount(userId: string, email: string, tokens: TokenResponse) {
  if (!tokens.refresh_token) throw new Error("Google did not return a refresh token; please try connecting again");
  const data = {
    email,
    refreshTokenEnc: encrypt(tokens.refresh_token),
    accessTokenEnc: encrypt(tokens.access_token),
    accessTokenExpiry: new Date(Date.now() + tokens.expires_in * 1000),
    connectedAt: new Date(),
    lastError: null,
  };
  await prisma.gmailAccount.upsert({ where: { userId }, create: { userId, ...data }, update: data });
}

/** Whose mailbox: a user's own Gmail (their id), or a consultant's connected Gmail */
export type MailboxOwner = string | { consultantId: string };

/** Saves a consultant's Gmail, connected by their recruiter (Consultant Email Configuration) */
export async function saveConsultantMailbox(consultantId: string, connectedById: string, email: string, tokens: TokenResponse) {
  if (!tokens.refresh_token) throw new Error("Google did not return a refresh token; please try connecting again");
  const data = {
    email,
    authType: "oauth",
    appPasswordEnc: null,
    refreshTokenEnc: encrypt(tokens.refresh_token),
    accessTokenEnc: encrypt(tokens.access_token),
    accessTokenExpiry: new Date(Date.now() + tokens.expires_in * 1000),
    connectedById,
    connectedAt: new Date(),
    lastError: null,
  };
  await prisma.consultantMailbox.upsert({ where: { consultantId }, create: { consultantId, ...data }, update: data });
}

async function consultantAccessToken(consultantId: string): Promise<string> {
  const box = await prisma.consultantMailbox.findUnique({ where: { consultantId } });
  if (!box) throw new GmailNotConnectedError("This consultant's Gmail is not connected");
  // Connected with an App Password: read over IMAP, there's no Google token
  if (!box.refreshTokenEnc) throw new GmailNotConnectedError("This consultant's Gmail is connected with an App Password, not Google sign-in");
  const refreshToken = box.refreshTokenEnc;
  if (box.accessTokenEnc && box.accessTokenExpiry && box.accessTokenExpiry.getTime() > Date.now() + 60_000) {
    return decrypt(box.accessTokenEnc);
  }
  try {
    const tokens = await tokenRequest({ refresh_token: decrypt(refreshToken), grant_type: "refresh_token" });
    await prisma.consultantMailbox.update({
      where: { consultantId },
      data: { accessTokenEnc: encrypt(tokens.access_token), accessTokenExpiry: new Date(Date.now() + tokens.expires_in * 1000), lastError: null },
    });
    return tokens.access_token;
  } catch (err) {
    if (err instanceof GmailAuthError && err.code === "invalid_grant") {
      await prisma.consultantMailbox.update({ where: { consultantId }, data: { lastError: "Access expired. Please reconnect." } });
      throw new GmailNotConnectedError("This consultant's Gmail access expired. Please reconnect it.");
    }
    throw err;
  }
}

/** Forget a consultant's Gmail; a Google sign-in token is revoked at Google too (best effort) */
export async function disconnectConsultant(consultantId: string) {
  const box = await prisma.consultantMailbox.findUnique({ where: { consultantId } });
  if (!box) return;
  if (box.refreshTokenEnc) {
    try {
      await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(decrypt(box.refreshTokenEnc))}`, { method: "POST" });
    } catch {
      // Already revoked or unreachable; deleting locally is what matters
    }
  }
  await prisma.consultantMailbox.delete({ where: { consultantId } });
}

/** A valid access token for the mailbox, refreshing (and caching) it when it is about to expire. */
export async function getAccessToken(owner: MailboxOwner): Promise<string> {
  if (typeof owner !== "string") return consultantAccessToken(owner.consultantId);
  const userId = owner;
  const account = await prisma.gmailAccount.findUnique({ where: { userId } });
  if (!account) throw new GmailNotConnectedError("Gmail is not connected");

  if (account.accessTokenEnc && account.accessTokenExpiry && account.accessTokenExpiry.getTime() > Date.now() + 60_000) {
    return decrypt(account.accessTokenEnc);
  }

  try {
    const tokens = await tokenRequest({ refresh_token: decrypt(account.refreshTokenEnc), grant_type: "refresh_token" });
    await prisma.gmailAccount.update({
      where: { userId },
      data: {
        accessTokenEnc: encrypt(tokens.access_token),
        accessTokenExpiry: new Date(Date.now() + tokens.expires_in * 1000),
        lastError: null,
      },
    });
    return tokens.access_token;
  } catch (err) {
    if (err instanceof GmailAuthError && err.code === "invalid_grant") {
      // Revoked in Google, password changed, or removed by the Workspace admin
      await prisma.gmailAccount.update({ where: { userId }, data: { lastError: "Access expired. Please reconnect Gmail." } });
      throw new GmailNotConnectedError("Gmail access expired. Please reconnect.");
    }
    throw err;
  }
}

/** Revoke at Google (best effort) and forget the tokens. Daily counts are kept. */
export async function disconnect(userId: string) {
  const account = await prisma.gmailAccount.findUnique({ where: { userId } });
  if (!account) return;
  try {
    await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(decrypt(account.refreshTokenEnc))}`, { method: "POST" });
  } catch {
    // Already revoked or unreachable; deleting locally is what matters
  }
  await prisma.gmailAccount.delete({ where: { userId } });
}
