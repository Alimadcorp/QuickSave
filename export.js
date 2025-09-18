import fs from "fs";
import path from "path";
import fetch from "node-fetch";

const SLACK_TOKEN =
  process.env.SLACK_TOKEN ||
  "xoxp-...";
// Make a slack user bot using the manifest.json, install it to your account, get the user oauth token, put it here and then go node export.js

if (!SLACK_TOKEN) {
  console.error("Missing SLACK_TOKEN env var");
  process.exit(1);
}

const outDir = path.join(process.cwd(), "dms");
if (!fs.existsSync(outDir)) fs.mkdirSync(outDir);

async function safeFetch(url) {
  while (true) {
    const r = await fetch(url, {
      headers: { Authorization: `Bearer ${SLACK_TOKEN}` },
    });
    if (r.status === 429) {
      const retryAfter = r.headers.get("retry-after");
      const waitMs = (retryAfter ? parseInt(retryAfter, 10) : 5) * 1000;
      console.warn(`Rate limited. Waiting ${waitMs / 1000}s...`);
      await new Promise((res) => setTimeout(res, waitMs));
      continue;
    }
    const j = await r.json();
    if (!j.ok) throw new Error(j.error);
    return j;
  }
}

function formatTime(ts) {
  const d = new Date(ts * 1000);
  return d.toTimeString().split(" ")[0];
}

function formatDate(ts) {
  const d = new Date(ts * 1000);
  return d.toLocaleDateString("en-GB");
}

async function buildUserMap() {
  const cacheFile = path.join(process.cwd(), "users.json");
  if (fs.existsSync(cacheFile)) {
    console.log("Loading cached users.json...");
    return JSON.parse(fs.readFileSync(cacheFile, "utf8"));
  }

  let cursor,
    users = {},
    total = 0;
  console.log("Fetching user list...");
  do {
    let url = "https://slack.com/api/users.list?limit=1000";
    if (cursor) url += `&cursor=${cursor}`;
    const j = await safeFetch(url);
    for (const u of j.members) {
      users[u.id] =
        u.profile?.display_name || u.profile?.real_name || u.name || u.id;
    }
    total += j.members.length;
    console.log(`  → Got ${total} users so far`);
    cursor = j.response_metadata?.next_cursor;
  } while (cursor);

  console.log(`Total users fetched: ${Object.keys(users).length}`);
  fs.writeFileSync(cacheFile, JSON.stringify(users, null, 2), "utf8");
  console.log("Saved users.json for future runs");
  return users;
}

async function fetchAllIMs() {
  let cursor,
    all = [];
  console.log("Fetching DM channels...");
  do {
    let url = "https://slack.com/api/conversations.list?types=im&limit=1000";
    if (cursor) url += `&cursor=${cursor}`;
    const j = await safeFetch(url);
    all.push(...j.channels);
    console.log(`  → Got ${all.length} DMs so far`);
    cursor = j.response_metadata?.next_cursor;
  } while (cursor);
  console.log(`Total DMs found: ${all.length}`);
  return all;
}

async function fetchAllMessages(channel) {
  let cursor,
    all = [],
    fetched = 0;
  do {
    let url = `https://slack.com/api/conversations.history?channel=${channel}&limit=1000`;
    if (cursor) url += `&cursor=${cursor}`;
    const j = await safeFetch(url);
    all.push(...j.messages);
    fetched += j.messages.length;
    process.stdout.write(`  → ${fetched} messages fetched in ${channel}\r`);
    cursor = j.response_metadata?.next_cursor;
  } while (cursor);
  process.stdout.write("\n");
  return all.reverse();
}

async function fetchReplies(channel, ts) {
  const url = `https://slack.com/api/conversations.replies?channel=${channel}&ts=${ts}`;
  const j = await safeFetch(url);
  return j.messages?.slice(1) || [];
}

function formatMessage(m, usersById, replies = [], lastDate = "") {
  const time = formatTime(m.ts);
  const date = formatDate(m.ts);
  let out = "";
  if (date !== lastDate) out += `\n${date}\n`;

  const user = usersById[m.user] || m.username || "system";
  let line = `${time} ${user}: ${m.text || ""}`;
  if (m.files) {
    line += " " + m.files.map((f) => `[File: ${f.url_private}]`).join(" ");
  }
  if (m.reactions) {
    const reactStr = m.reactions.map((r) => `:${r.name}:`).join(" ");
    line += ` [Reactions: ${reactStr}]`;
  }
  out += line + "\n";

  for (const r of replies) {
    const rt = formatTime(r.ts);
    const ru = usersById[r.user] || r.username || "system";
    let rline = `    ${rt} ${ru}: ${r.text || ""}`;
    if (r.files) {
      rline += " " + r.files.map((f) => `[File: ${f.url_private}]`).join(" ");
    }
    if (r.reactions) {
      const reactStr = r.reactions.map((re) => `:${re.name}:`).join(" ");
      rline += ` [Reactions: ${reactStr}]`;
    }
    out += rline + "\n";
  }
  return { out, date };
}

async function main() {
  const users = await buildUserMap();
  const ims = await fetchAllIMs();
  const total = ims.length;
  let count = 0;

  for (const ch of ims) {
    const uid = ch.user;
    const uname = users[uid] || uid;
    console.log(`\n--- Fetching DM with ${uname} ---`);
    const msgs = await fetchAllMessages(ch.id);

    let lastDate = "";
    let text = "";
    for (const m of msgs) {
      let replies = [];
      if (m.thread_ts && m.thread_ts === m.ts && m.reply_count > 0) {
        replies = await fetchReplies(ch.id, m.thread_ts);
      }
      const { out, date } = formatMessage(m, users, replies, lastDate);
      lastDate = date;
      text += out;
    }

    fs.writeFileSync(
      path
        .join(outDir, `${uname}.txt`)
        .replace(/[<>:"/\\|?*]+/g, "_")
        .trim(),
      text.trim() + "\n"
    );
    count++;
    console.log(`Saved ${uname}.txt (${count}/${total} total done)`);
  }
  moveFiles();

  console.log("✅ All DMs saved!");
}

function moveFiles() {
  const prefix = path.join(outDir).replace(/[<>:"/\\|?*]+/g, "_").trim()+"_";
  const saveDir = path.join(process.cwd(), "dms");

  if (!fs.existsSync(saveDir)) {
    fs.mkdirSync(saveDir);
  }

  fs.readdirSync(process.cwd()).forEach((file) => {
    if (file.startsWith(prefix)) {
      const oldPath = path.join(process.cwd(), file);
      const newName = file.slice(prefix.length);
      const newPath = path.join(saveDir, newName);

      fs.renameSync(oldPath, newPath);
      console.log(`Moved: ${file} -> save/${newName}`);
    }
  });
}

main().catch(e => console.error(e));
