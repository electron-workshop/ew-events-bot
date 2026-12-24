import crypto from "node:crypto";
import { config } from "../config.js";
import { log } from "../logger.js";
import { version } from "../version.js";
import { isGithubConfigured, getIssue } from "./github.js";
import {
  listFeedback,
  updateFeedback,
  getFeedbackByInboxId,
} from "../store/pendingFeedback.js";

// The team's private feedback inbox, where feedback is tracked alongside other
// tools. It's optional, and people using the bot never deal with it: replies and
// progress are collected from there and sent by this bot, as this bot.
//
// The inbox is never told who someone is. It gets an opaque ID, plus a name only
// if they chose to send it with their name.
const POLL_MS = 20_000;
const SLOW_MS = 10 * 60 * 1000;
const UNREACHABLE = /chat not found|blocked|deactivated|can't initiate/i;

export function isInboxConfigured() {
  return Boolean(config.feedbackUrl && config.feedbackToken);
}

function opaqueId(userId) {
  return crypto
    .createHmac("sha256", config.telegramBotToken)
    .update(`feedback:${userId}`)
    .digest("hex")
    .slice(0, 32);
}

async function call(method, path, body) {
  const response = await fetch(config.feedbackUrl + path, {
    method,
    headers: {
      Authorization: `Bearer ${config.feedbackToken}`,
      "Content-Type": "application/json",
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`feedback inbox returned ${response.status}`);
  return result;
}

/** Passes one piece of feedback on. Safe to repeat: the reference stops doubles. */
export async function forwardFeedback(entry) {
  const { id } = await call("POST", "/bot/feedback", {
    ref: entry.id,
    text: entry.text,
    name: entry.anonymous ? "" : entry.from.label,
    notify: entry.notify !== false,
    who: opaqueId(entry.from.id),
    version,
  });
  updateFeedback(entry.id, { inboxId: id });
}

/** Everything this person has sent, with its status and replies. */
export async function feedbackFrom(userId) {
  const { items } = await call("GET", `/bot/mine?who=${opaqueId(userId)}`);
  return items;
}

export async function setNotify(userId, inboxId, notify) {
  await call("POST", "/bot/mine", { id: inboxId, who: opaqueId(userId), notify });
}

async function mark(entry, status, link) {
  await call("POST", "/bot/mark", { id: entry.inboxId, status, link });
}

async function forwardWaiting() {
  for (const entry of listFeedback()) {
    if (entry.forward && !entry.inboxId) await forwardFeedback(entry);
  }
}

// Filing an issue means it's planned. Closing it says how it went.
async function followIssues(checkClosed) {
  for (const entry of listFeedback()) {
    if (!entry.inboxId || !entry.issueUrl || entry.issueDone) continue;
    if (!entry.issueLinked) {
      await mark(entry, "planned", entry.issueUrl);
      updateFeedback(entry.id, { issueLinked: true });
    }
    if (!checkClosed || !isGithubConfigured()) continue;
    const issue = await getIssue(entry.issueUrl.split("/").at(-1));
    if (issue.state !== "closed") continue;
    await mark(entry, issue.state_reason === "completed" ? "done" : "notplanned", entry.issueUrl);
    updateFeedback(entry.id, { issueDone: true });
  }
}

async function deliverMessages(telegram) {
  for (const message of await call("GET", "/bot/outbox")) {
    const entry = getFeedbackByInboxId(String(message.id).split(".")[0]);
    let ok = Boolean(entry);
    try {
      if (entry) await telegram.sendMessage(entry.from.id, message.text);
    } catch (error) {
      // Someone who has blocked the bot can't ever be reached. Anything else is
      // left where it is and tried again next time round.
      if (!UNREACHABLE.test(error.message)) throw error;
      ok = false;
    }
    await call("POST", "/bot/outbox", { id: message.id, ok });
  }
}

export function startFeedbackInbox(bot) {
  if (!isInboxConfigured()) return;
  const failing = new Set();
  let lastSlow = 0;

  // One line in the log when something starts failing, not one every 20 seconds.
  async function step(name, run) {
    try {
      await run();
      failing.delete(name);
      return true;
    } catch (error) {
      if (!failing.has(name)) log("feedback", `${name} failed, will keep trying: ${error.message}`);
      failing.add(name);
      return false;
    }
  }

  async function round() {
    const slow = Date.now() - lastSlow >= SLOW_MS;
    if (slow) {
      lastSlow = Date.now();
      await step("checking in", async () => {
        const me = await bot.telegram.getMe();
        // This bot is open to everyone, so there's no list of people to give.
        await call("POST", "/bot/hello", {
          version,
          username: me.username,
          direct: Boolean(me.has_main_web_app),
          users: [],
        });
      });
    }
    await step("passing feedback on", forwardWaiting);
    await step("following issues", () => followIssues(slow));
    await step("collecting replies", () => deliverMessages(bot.telegram));
    setTimeout(round, POLL_MS).unref();
  }
  round();
}
