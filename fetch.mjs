// Her gün GitHub Actions'ta çalışır. YouTube, Instagram ve TikTok'tan toplam ve video bazlı izlenmeleri çekip stats.json'a yazar.
// Secret'lar: YT_API_KEY, IG_TOKEN_<KANAL>, TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET, TIKTOK_REFRESH_<KANAL>
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";

const cfg = JSON.parse(readFileSync("channels.json", "utf8"));
const path = "stats.json";
const stats = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { updated: null, accounts: {} };
const today = new Date().toISOString().slice(0, 10);
const MAX = 50; // hesap başına en fazla video
const errors = [];

function save(key, data) {
  const prev = stats.accounts[key] || { history: [] };
  const history = (prev.history || []).filter((h) => h.d !== today);
  history.push({ d: today, v: data.views });
  stats.accounts[key] = { ...prev, ...data, history: history.slice(-400), at: new Date().toISOString() };
}
const J = async (url, opt) => {
  const r = await fetch(url, opt);
  return r.json();
};

async function youtube(ch) {
  const h = ch.accounts.youtube?.handle;
  const key = process.env.YT_API_KEY;
  if (!h || !key) return;
  const c = await J(`https://www.googleapis.com/youtube/v3/channels?part=statistics,contentDetails&forHandle=${encodeURIComponent(h)}&key=${key}`);
  const it = c.items?.[0];
  if (!it) throw new Error(`YouTube kanalı bulunamadı: ${h} ${c.error?.message || ""}`);
  const uploads = it.contentDetails.relatedPlaylists.uploads;
  const ids = [];
  let page = "";
  while (ids.length < MAX) {
    const p = await J(`https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&maxResults=50&playlistId=${uploads}&pageToken=${page}&key=${key}`);
    ids.push(...(p.items || []).map((x) => x.contentDetails.videoId));
    if (!p.nextPageToken) break;
    page = p.nextPageToken;
  }
  const videos = [];
  for (let i = 0; i < Math.min(ids.length, MAX); i += 50) {
    const v = await J(`https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics&id=${ids.slice(i, i + 50).join(",")}&key=${key}`);
    for (const x of v.items || []) {
      videos.push({
        id: x.id, title: x.snippet.title, date: x.snippet.publishedAt,
        thumb: x.snippet.thumbnails?.medium?.url, url: `https://youtu.be/${x.id}`,
        views: +x.statistics.viewCount || 0, likes: +x.statistics.likeCount || 0, comments: +x.statistics.commentCount || 0,
      });
    }
  }
  const s = it.statistics;
  save(`${ch.id}.youtube`, { views: +s.viewCount, followers: +s.subscriberCount, posts: +s.videoCount, label: "toplam izlenme", videos });
  console.log(`YT ${ch.name}: ${s.viewCount} (${videos.length} video)`);
}

async function instagram(ch) {
  const a = ch.accounts.instagram;
  const token = process.env[`IG_TOKEN_${ch.id.toUpperCase()}`];
  if (!a?.userId || !token) return;
  const base = "https://graph.facebook.com/v22.0";
  const until = Math.floor(Date.now() / 1000), since = until - 28 * 86400;
  const ins = await J(`${base}/${a.userId}/insights?metric=views&period=day&metric_type=total_value&since=${since}&until=${until}&access_token=${token}`);
  if (ins.error) throw new Error(`Instagram ${a.username}: ${ins.error.message}`);
  const prof = await J(`${base}/${a.userId}?fields=followers_count,media_count&access_token=${token}`);
  const m = await J(`${base}/${a.userId}/media?fields=id,caption,media_type,permalink,timestamp,thumbnail_url,media_url,like_count,comments_count&limit=${MAX}&access_token=${token}`);
  const videos = [];
  for (const x of m.data || []) {
    let views = null;
    try {
      const r = await J(`${base}/${x.id}/insights?metric=views&access_token=${token}`);
      views = r.data?.[0]?.values?.[0]?.value ?? null;
    } catch {}
    videos.push({
      id: x.id, title: (x.caption || "").split("\n")[0].slice(0, 120) || "(açıklamasız)", date: x.timestamp,
      thumb: x.thumbnail_url || (x.media_type === "IMAGE" ? x.media_url : undefined), url: x.permalink,
      views: views ?? 0, likes: x.like_count, comments: x.comments_count,
    });
  }
  save(`${ch.id}.instagram`, { views: ins.data?.[0]?.total_value?.value ?? 0, followers: prof.followers_count, posts: prof.media_count, label: "son 28 gün", videos });
  console.log(`IG ${ch.name}: ${videos.length} gönderi`);
}

async function tiktok(ch) {
  const id = ch.id.toUpperCase();
  const refresh = process.env[`TIKTOK_REFRESH_${id}`];
  const ck = process.env.TIKTOK_CLIENT_KEY, cs = process.env.TIKTOK_CLIENT_SECRET;
  if (!ch.accounts.tiktok?.username || !refresh || !ck || !cs) return;
  const tok = await J("https://open.tiktokapis.com/v2/oauth/token/", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_key: ck, client_secret: cs, grant_type: "refresh_token", refresh_token: refresh }),
  });
  if (!tok.access_token) throw new Error(`TikTok giriş hatası ${ch.name}: ${tok.error_description || JSON.stringify(tok)}`);
  if (tok.refresh_token && tok.refresh_token !== refresh) {
    mkdirSync(".secrets-out", { recursive: true });
    writeFileSync(`.secrets-out/TIKTOK_REFRESH_${id}`, tok.refresh_token);
  }
  const auth = { Authorization: `Bearer ${tok.access_token}` };
  const u = await J("https://open.tiktokapis.com/v2/user/info/?fields=follower_count,video_count,likes_count", { headers: auth });
  const videos = [];
  let cursor = 0, more = true;
  while (more && videos.length < MAX) {
    const r = await J("https://open.tiktokapis.com/v2/video/list/?fields=id,title,video_description,cover_image_url,share_url,view_count,like_count,comment_count,create_time", {
      method: "POST", headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ max_count: 20, cursor }),
    });
    if (r.error?.code && r.error.code !== "ok") throw new Error(`TikTok video listesi ${ch.name}: ${r.error.message}`);
    for (const x of r.data?.videos || []) {
      videos.push({
        id: x.id, title: (x.title || x.video_description || "").slice(0, 120) || "(açıklamasız)",
        date: new Date(x.create_time * 1000).toISOString(), thumb: x.cover_image_url, url: x.share_url,
        views: x.view_count || 0, likes: x.like_count, comments: x.comment_count,
      });
    }
    more = r.data?.has_more; cursor = r.data?.cursor;
  }
  const total = videos.reduce((s, v) => s + v.views, 0);
  const uu = u.data?.user || {};
  save(`${ch.id}.tiktok`, { views: total, followers: uu.follower_count, posts: uu.video_count, label: `son ${videos.length} video`, videos });
  console.log(`TT ${ch.name}: ${total} (${videos.length} video)`);
}

for (const ch of cfg.channels) {
  for (const fn of [youtube, instagram, tiktok]) {
    try { await fn(ch); } catch (e) { errors.push(`${fn.name} ${ch.id}: ${e.message}`); console.warn(errors.at(-1)); }
  }
}
stats.updated = new Date().toISOString();
stats.errors = errors;
writeFileSync(path, JSON.stringify(stats));
