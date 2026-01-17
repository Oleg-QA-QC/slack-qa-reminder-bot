import "dotenv/config";
import cron from "node-cron";
import { WebClient } from "@slack/web-api";
import { DateTime } from "luxon";

const slack = new WebClient(process.env.SLACK_BOT_TOKEN);

const CHANNEL_ID = process.env.TEAM_DAILY_CHANNEL_ID;
const TIMEZONE = process.env.TIMEZONE || "Europe/Kyiv";

if (!process.env.SLACK_BOT_TOKEN) throw new Error("Missing SLACK_BOT_TOKEN");
if (!CHANNEL_ID) throw new Error("Missing TEAM_DAILY_CHANNEL_ID");

async function fetchChannelMembers(channelId) {
  const members = [];
  let cursor;

  while (true) {
    const res = await slack.conversations.members({
      channel: channelId,
      limit: 1000,
      cursor,
    });

    members.push(...(res.members || []));
    cursor = res.response_metadata?.next_cursor;
    if (!cursor) break;
  }

  return members;
}

async function fetchTodayPosters(channelId) {
  const now = DateTime.now().setZone(TIMEZONE);
  const startOfDay = now.startOf("day");
  const oldestTs = Math.floor(startOfDay.toSeconds());

  const posters = new Set();
  let cursor;

  const requiredPatterns = [/yesterday\s*:/i, /today\s*:/i, /blockers?\s*:/i];

  while (true) {
    const res = await slack.conversations.history({
      channel: channelId,
      oldest: String(oldestTs),
      limit: 200,
      cursor,
    });

    const messages = res.messages || [];

    for (const msg of messages) {
      if (!msg.user || msg.bot_id || msg.subtype === "bot_message") continue;

      const text = msg.text || "";
      const isValidReport = requiredPatterns.every((r) => r.test(text));

      if (isValidReport) {
        posters.add(msg.user);

        // додати реакцію тільки якщо її ще немає
        const alreadyReacted = (msg.reactions || []).some(
          (r) => r.name === "white_check_mark"
        );

        if (!alreadyReacted) {
          try {
            await slack.reactions.add({
              channel: channelId,
              timestamp: msg.ts,
              name: "white_check_mark",
            });
          } catch (e) {
            console.error("Reaction failed:", e.data || e.message);
          }
        }
      }
    }

    cursor = res.response_metadata?.next_cursor;
    if (!cursor) break;
  }

  return posters;
}

async function postChannelReminder(missingUserIds) {
  const mentions = missingUserIds.map((id) => `<@${id}>`).join(" ");

  const text =
    `Friendly reminder 👋\n` +
    `${mentions}\n\n` +
    `Please post your daily update in this channel using:\n` +
    `• *Yesterday:*\n• *Today:*\n• *Blockers:*\n\n` +
    `This helps us unblock issues early and keeps sprint progress visible. Thanks!`;

  await slack.chat.postMessage({
    channel: CHANNEL_ID,
    text,
  });
}

async function runReminder(label) {
  const now = DateTime.now().setZone(TIMEZONE);
  const weekday = now.weekday; // 1..7 (Mon..Sun)
  if (weekday >= 6) return; // skip weekends

  console.log(`[${now.toISO()}] Run: ${label}`);

  const [members, posters] = await Promise.all([
    fetchChannelMembers(CHANNEL_ID),
    fetchTodayPosters(CHANNEL_ID),
  ]);

  // Важливо: conversations.members повертає також ботів, якщо вони в каналі
  // Ми просто приберемо самого бота (через auth.test) і тих, хто вже постив
  const auth = await slack.auth.test();
  const botUserId = auth.user_id;

  const missing = members
    .filter((uid) => uid !== botUserId)
    .filter((uid) => !posters.has(uid));

  if (missing.length === 0) {
    console.log("Everyone has posted. ✅");
    return;
  }

  console.log("Missing:", missing.join(", "));
  await postChannelReminder(missing);
}

// 2 запуски: 13:00 та 16:00 Europe/Kyiv (пн–пт)
cron.schedule("0 13 * * 1-5", () => runReminder("13:00").catch(console.error), {
  timezone: TIMEZONE,
});
cron.schedule("0 16 * * 1-5", () => runReminder("16:00").catch(console.error), {
  timezone: TIMEZONE,
});

console.log(
  `Smart reminder bot started. TZ=${TIMEZONE}, channel=${CHANNEL_ID}`
);
