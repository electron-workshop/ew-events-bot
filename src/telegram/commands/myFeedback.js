import { Markup } from "telegraf";
import { answerCb } from "../answerCb.js";
import { feedbackFrom, isInboxConfigured, setNotify } from "../../services/feedbackInbox.js";
import { log } from "../../logger.js";

const SHOWN = 5;
const TEXT_MAX = 300;

const shorten = (text) => (text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 1)}…` : text);

function describe(items) {
  const parts = items.map((item, index) =>
    [`${index + 1}. ${shorten(item.text)}`, item.label, ...item.thread.map((reply) => `EW team: ${shorten(reply.text)}`)].join("\n")
  );
  return `Your latest feedback\n\n${parts.join("\n\n")}`;
}

function keyboard(items) {
  return Markup.inlineKeyboard(
    items.map((item, index) => [
      Markup.button.callback(
        `${index + 1}: messages ${item.notify ? "on" : "off"}`,
        `fb_mine:${item.id}:${item.notify ? "off" : "on"}`
      ),
    ])
  );
}

export async function handleMyFeedback(ctx) {
  // Someone's feedback is between them and the team, so never in a group.
  if (ctx.chat.type !== "private") {
    await ctx.reply("Send me /my_feedback in a private chat to see yours.");
    return;
  }
  if (!isInboxConfigured()) {
    await ctx.reply("There's nothing to show yet.");
    return;
  }

  let items;
  try {
    items = (await feedbackFrom(ctx.from.id)).slice(0, SHOWN);
  } catch (error) {
    log("feedback", `couldn't list feedback: ${error.message}`);
    await ctx.reply("I couldn't get your feedback just now. Try again in a minute.");
    return;
  }

  if (!items.length) {
    await ctx.reply("You haven't sent any feedback yet. /feedback is the place to start.");
    return;
  }
  await ctx.reply(describe(items), keyboard(items));
}

export function registerMyFeedbackHandlers(bot) {
  bot.action(/^fb_mine:([0-9a-f]{16}):(on|off)$/, async (ctx) => {
    const notify = ctx.match[2] === "on";
    try {
      await setNotify(ctx.from.id, ctx.match[1], notify);
      await answerCb(ctx, notify ? "I'll message you about it." : "No more messages about it.");
      const items = (await feedbackFrom(ctx.from.id)).slice(0, SHOWN);
      await ctx.editMessageText(describe(items), keyboard(items)).catch(() => {});
    } catch (error) {
      log("feedback", `couldn't change messages: ${error.message}`);
      await answerCb(ctx, "That didn't work. Try again in a minute.");
    }
  });
}
