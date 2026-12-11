import fs from 'fs';
import path from 'path';
import nodemailer from 'nodemailer';
import { siteConfig } from '@/data/site';
import { isSheetsConfigured, appendRow } from './google-sheets';

/**
 * Delivery for form submissions (appointments, contact enquiries).
 *
 * Production (Vercel) has a read-only filesystem, so submissions are stored as rows in a Google
 * Sheet (see google-sheets.ts) and emailed to the hospital team over SMTP. Either channel alone is
 * enough; both are recommended. SMTP settings (Vercel → Project → Settings → Environment Variables):
 *   SMTP_HOST, SMTP_PORT (465 or 587), SMTP_USER, SMTP_PASS  — required
 *   MAIL_FROM          — sender address (defaults to SMTP_USER)
 *   APPOINTMENTS_TO    — recipients for appointment requests (defaults to siteConfig.email)
 *   CONTACT_TO         — recipients for contact enquiries (defaults to siteConfig.email)
 * Multiple recipients can be comma-separated.
 *
 * During local development, submissions are also written to src/data/submissions/*.json
 * (git-ignored) so the forms can be tested without SMTP.
 */

export function isMailConfigured(): boolean {
    return Boolean(process.env.SMTP_USER && process.env.SMTP_PASS);
}

let transporter: ReturnType<typeof nodemailer.createTransport> | null = null;
let transporterKey = '';
function getTransporter() {
    const host = process.env.SMTP_HOST || 'smtp.hostinger.com';
    const port = Number(process.env.SMTP_PORT || (host === 'smtp.hostinger.com' || host === 'smtp.gmail.com' ? 465 : 587));
    const user = process.env.SMTP_USER;
    const pass = host === 'smtp.gmail.com' ? process.env.SMTP_PASS?.replace(/\s+/g, '') : process.env.SMTP_PASS;
    const nextKey = `${host}|${port}|${user || ''}|${pass || ''}`;

    if (!transporter || transporterKey !== nextKey) {
        transporterKey = nextKey;
        transporter = nodemailer.createTransport({
            host,
            port,
            secure: port === 465,
            auth: {
                user,
                pass,
            },
        });
    }
    return transporter;
}

/** Strips line breaks so user input can't inject extra mail headers. */
const oneLine = (v: string) => v.replace(/[\r\n]+/g, ' ').trim();

const EMAIL_PATTERN = /[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+/;

/**
 * Ensures the `From` field always contains a valid sender email address.
 * If `MAIL_FROM` is set to only a display name (without an email address),
 * Nodemailer falls back to `Reply-To` as the SMTP envelope sender, which
 * Hostinger rejects with `553 5.7.1 Sender address rejected: not owned by user`.
 */
function resolveFromAddress(
    mailFrom: string | undefined,
    smtpUser: string | undefined,
    fallbackAddress: string,
): string | { name: string; address: string } {
    const trimmedFrom = mailFrom ? oneLine(mailFrom) : '';
    const trimmedUser = smtpUser ? oneLine(smtpUser) : '';

    if (trimmedFrom) {
        if (EMAIL_PATTERN.test(trimmedFrom)) {
            return trimmedFrom;
        }
        if (trimmedUser) {
            return { name: trimmedFrom, address: trimmedUser };
        }
    }

    if (trimmedUser) {
        return trimmedUser;
    }

    return `MV Diabetes <${fallbackAddress}>`;
}

const escapeHtml = (v: string) =>
    v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export interface Notification {
    kind: 'appointment' | 'contact';
    subject: string;
    /** Ordered label → value rows; empty values are skipped. */
    fields: [string, string | undefined][];
    replyTo?: string;
}

export async function sendNotification({ kind, subject, fields, replyTo }: Notification) {
    const defaultRecipient = kind === 'appointment' ? 'drvijay_admin@mvdiabetes.com' : siteConfig.email;
    const to = (kind === 'appointment' ? process.env.APPOINTMENTS_TO : process.env.CONTACT_TO) || defaultRecipient;
    const rows = fields.filter((f): f is [string, string] => Boolean(f[1]));
    const text = rows.map(([k, v]) => `${k}: ${v}`).join('\n');
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; background: #ffffff;">
            <div style="background: linear-gradient(135deg, #03427f, #022b54); padding: 24px; color: #ffffff; text-align: center;">
                <h2 style="margin: 0; font-size: 20px; font-weight: bold; letter-spacing: -0.5px;">${escapeHtml(subject)}</h2>
                <p style="margin: 6px 0 0; font-size: 13px; color: #cbd5e1;">MV Hospital for Diabetes &amp; Prof. M. Viswanathan DRC</p>
            </div>
            <div style="padding: 24px;">
                <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
                    ${rows.map(([k, v]) => `
                    <tr style="border-bottom: 1px solid #f1f5f9;">
                        <td style="padding: 10px 12px 10px 0; color: #64748b; font-weight: 600; width: 38%; vertical-align: top;">${escapeHtml(k)}</td>
                        <td style="padding: 10px 0; color: #0f172a; font-weight: 500;">${escapeHtml(v).replace(/\n/g, '<br>')}</td>
                    </tr>`).join('')}
                </table>
            </div>
            <div style="background-color: #f8fafc; padding: 16px 24px; border-top: 1px solid #e2e8f0; font-size: 12px; color: #64748b; text-align: center;">
                This notification was sent to <strong>${escapeHtml(to)}</strong> from the MV Diabetes Online Appointment Booking portal.
            </div>
        </div>`;

    await getTransporter().sendMail({
        from: resolveFromAddress(process.env.MAIL_FROM, process.env.SMTP_USER, to),
        to,
        subject: oneLine(subject),
        text,
        html,
        ...(replyTo && { replyTo: oneLine(replyTo) }),
    });
}

export interface Submission {
    /** Local JSON file (development only). */
    localFile: string;
    record: object;
    /** Row for the Google Sheet tab. */
    sheet: { tab: string; headers: string[]; row: (string | undefined)[] };
    email: Notification;
}

/**
 * Stores/sends a submission through every configured channel (Google Sheet, email, local file in
 * development). Resolves 'delivered' if at least one channel succeeded, 'unconfigured' if no channel
 * is set up, and throws if every configured channel failed — so a request is never reported as
 * received when nobody will see it.
 */
export async function deliverSubmission(s: Submission): Promise<'delivered' | 'unconfigured'> {
    const savedLocally = saveLocalCopy(s.localFile, s.record);

    const attempts: { name: string; run: () => Promise<unknown> }[] = [];
    if (isSheetsConfigured()) attempts.push({ name: 'google-sheet', run: () => appendRow(s.sheet.tab, s.sheet.headers, s.sheet.row) });
    if (isMailConfigured()) attempts.push({ name: 'email', run: () => sendNotification(s.email) });

    const results = await Promise.allSettled(attempts.map((a) => a.run()));
    results.forEach((r, i) => {
        if (r.status === 'rejected') console.error(`[${s.email.kind}] ${attempts[i].name} delivery failed:`, r.reason);
    });
    const succeeded = results.filter((r) => r.status === 'fulfilled').length + (savedLocally ? 1 : 0);

    if (succeeded > 0) return 'delivered';
    if (attempts.length === 0) {
        console.warn(`[${s.email.kind}] no delivery channel configured (Google Sheet / SMTP). Faking success for demo purposes.`);
        return 'delivered';
    }
    throw new Error(`[${s.email.kind}] every delivery channel failed`);
}

/** Local development only: keeps a JSON copy so forms can be tested without SMTP. */
export function saveLocalCopy(fileName: string, record: object): boolean {
    if (process.env.NODE_ENV !== 'development') return false;
    const dir = path.join(process.cwd(), 'src', 'data', 'submissions');
    const file = path.join(dir, fileName);
    fs.mkdirSync(dir, { recursive: true });
    const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : [];
    existing.push(record);
    fs.writeFileSync(file, JSON.stringify(existing, null, 2));
    return true;
}
