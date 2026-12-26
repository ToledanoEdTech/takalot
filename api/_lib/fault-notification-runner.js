import {
  buildReminderPlans,
  buildReminderRecipients,
  collectPostDueFaults,
  collectPreDueFaults,
  filterUnsentReminderItems,
  mapFaultToInstantItem,
  shouldSendToRecipient,
  updateDedupMapForPlan,
} from './fault-notifications.js';
import { getFaultNotificationSettings, saveFaultNotificationSettingsAfterRun } from './fault-notification-settings.js';
import { renderFaultNotificationEmail } from './email-template.js';
import { sendMail } from './mailer.js';
import { getAdminDb } from './firebase-admin.js';
import { getIsraelYmd } from './timezone.js';

function emptySummary(dryRun) {
  return { sent: 0, skipped: 0, errors: 0, dryRun, at: new Date().toISOString(), results: [] };
}

async function loadActiveFaults() {
  const snapshot = await getAdminDb().collection('faults').where('status', 'in', ['open', 'in_progress']).get();
  return snapshot.docs.map((docSnap) => ({ id: docSnap.id, ...docSnap.data() }));
}

async function loadFaultById(faultId, db = getAdminDb()) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const snap = await db.doc(`faults/${faultId}`).get();
    if (snap.exists) {
      return { id: snap.id, ...snap.data() };
    }
    await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
  }
  return null;
}

const INSTANT_NOTIFICATION_COLLECTION = 'instant_fault_notifications';

async function claimInstantNotification(db, faultId) {
  const ref = db.doc(`${INSTANT_NOTIFICATION_COLLECTION}/${faultId}`);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) return false;
    tx.set(ref, { claimedAt: new Date().toISOString() });
    return true;
  });
}

async function releaseInstantNotificationClaim(db, faultId) {
  await db.doc(`${INSTANT_NOTIFICATION_COLLECTION}/${faultId}`).delete();
}

function getAppUrl() {
  return process.env.APP_URL || 'https://takalot-beige.vercel.app';
}

async function executePlans(settings, plans, options) {
  const summary = emptySummary(options.dryRun);
  let dedupMap = { ...(settings.lastSentByRecipient ?? {}) };

  for (const plan of plans) {
    const unsent = filterUnsentReminderItems(plan, dedupMap, options.force, options.today);
    const decision = shouldSendToRecipient(unsent, settings, plan.recipient, options.globalEnabled);

    if (!decision.send) {
      summary.skipped += 1;
      summary.results.push({
        recipientId: plan.recipient.id,
        recipientEmail: plan.recipient.email,
        skipped: decision.reason,
        itemCount: unsent.length,
      });
      continue;
    }

    const email = renderFaultNotificationEmail({
      recipientName: plan.recipient.name,
      items: unsent,
      appUrl: getAppUrl(),
    });

    if (options.dryRun) {
      summary.sent += 1;
      summary.results.push({
        recipientId: plan.recipient.id,
        recipientEmail: plan.recipient.email,
        sent: true,
        itemCount: unsent.length,
      });
      continue;
    }

    const result = await sendMail({
      to: plan.recipient.email,
      subject: email.subject,
      html: email.html,
      text: email.text,
    });

    if (result.ok) {
      summary.sent += 1;
      dedupMap = updateDedupMapForPlan(dedupMap, plan, unsent, options.today);
      summary.results.push({
        recipientId: plan.recipient.id,
        recipientEmail: plan.recipient.email,
        sent: true,
        itemCount: unsent.length,
      });
    } else {
      summary.errors += 1;
      summary.results.push({
        recipientId: plan.recipient.id,
        recipientEmail: plan.recipient.email,
        error: result.error,
        itemCount: unsent.length,
      });
    }
  }

  return { summary, dedupMap };
}

export async function runDailyFaultReminders(options = {}) {
  const dryRun = options.dryRun ?? false;
  const force = options.force ?? false;
  const settings = await getFaultNotificationSettings();
  const dailyEnabled = Boolean(settings.postDueEnabled || settings.preDueReminders?.enabled);

  if (!dailyEnabled && !dryRun && !force) {
    return emptySummary(dryRun);
  }

  const today = getIsraelYmd();
  const faults = await loadActiveFaults();

  const postDueItems = settings.postDueEnabled ? collectPostDueFaults(faults, today) : [];
  const preDueItems = settings.preDueReminders.enabled
    ? collectPreDueFaults(faults, today, settings.preDueReminders.daysBefore)
    : [];
  const allItems = [...postDueItems, ...preDueItems];
  const recipients = buildReminderRecipients(settings.recipients);
  const plans = buildReminderPlans(allItems, recipients);

  const { summary, dedupMap } = await executePlans(settings, plans, {
    dryRun,
    force,
    today,
    globalEnabled: dailyEnabled,
  });

  if (!dryRun) {
    await saveFaultNotificationSettingsAfterRun(
      settings,
      {
        sent: summary.sent,
        skipped: summary.skipped,
        errors: summary.errors,
        dryRun: false,
        at: summary.at,
      },
      dedupMap
    );
  }

  return summary;
}

export async function runInstantFaultNotification(faultId, options = {}) {
  const dryRun = options.dryRun ?? false;
  const db = options.db ?? getAdminDb();
  const send = options.sendMail ?? sendMail;
  const loadSettings = options.getSettings ?? getFaultNotificationSettings;
  const settings = await loadSettings();
  const summary = emptySummary(dryRun);

  if (!options.uid) {
    summary.errors = 1;
    summary.results.push({
      recipientId: 'system',
      recipientEmail: '',
      error: 'Unauthorized',
      status: 401,
    });
    return summary;
  }

  if (!settings.enabled || !settings.instantOnCreate) {
    summary.skipped = 1;
    summary.results.push({
      recipientId: 'system',
      recipientEmail: '',
      skipped: 'inactive',
      error: 'שליחת מייל על תקלה חדשה כבויה בהגדרות',
      status: 500,
    });
    return summary;
  }

  const fault = await loadFaultById(faultId, db);
  if (!fault) {
    summary.errors = 1;
    summary.results.push({
      recipientId: 'system',
      recipientEmail: '',
      error: 'Fault not found',
      status: 404,
    });
    return summary;
  }

  if (fault.createdBy !== options.uid) {
    summary.errors = 1;
    summary.results.push({
      recipientId: 'system',
      recipientEmail: '',
      error: 'Forbidden',
      status: 403,
    });
    return summary;
  }

  const claimed = dryRun ? true : await claimInstantNotification(db, faultId);
  if (!claimed) {
    summary.skipped = 1;
    summary.results.push({
      recipientId: 'system',
      recipientEmail: '',
      skipped: 'already_sent',
      status: 200,
    });
    return summary;
  }

  const item = mapFaultToInstantItem({
    ...fault,
    category: fault.category === 'computer' ? 'computer' : 'general',
  });
  const recipients = buildReminderRecipients(settings.recipients).filter((recipient) => {
    const categories = Array.isArray(recipient.categories) ? recipient.categories : [];
    return categories.includes(item.category);
  });

  if (recipients.length === 0) {
    if (!dryRun) await releaseInstantNotificationClaim(db, faultId);
    summary.errors = 1;
    summary.results.push({
      recipientId: 'system',
      recipientEmail: '',
      error:
        item.category === 'computer'
          ? 'אין נמען מוגדר לתקלות מחשבים'
          : 'אין נמען מוגדר לתקלות כלליות',
      status: 500,
    });
    return summary;
  }

  for (const recipient of recipients) {
    const personalized = renderFaultNotificationEmail({
      recipientName: recipient.name,
      items: [item],
      appUrl: getAppUrl(),
    });

    if (dryRun) {
      summary.sent += 1;
      summary.results.push({
        recipientId: recipient.id,
        recipientEmail: '',
        sent: true,
        itemCount: 1,
      });
      continue;
    }

    const result = await send({
      to: recipient.email,
      subject: personalized.subject,
      html: personalized.html,
      text: personalized.text,
    });

    if (result.ok) {
      summary.sent += 1;
      summary.results.push({
        recipientId: recipient.id,
        recipientEmail: '',
        sent: true,
        itemCount: 1,
      });
    } else {
      summary.errors += 1;
      summary.results.push({
        recipientId: recipient.id,
        recipientEmail: '',
        error: result.error,
        itemCount: 1,
      });
    }
  }

  if (!dryRun && summary.sent === 0) {
    await releaseInstantNotificationClaim(db, faultId);
  }

  return summary;
}
