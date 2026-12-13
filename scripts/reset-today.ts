import { update } from "../lib/store";

const clearCache = process.argv.includes("--cache");
const today = new Date().toDateString();
const isToday = (timestamp: string) => new Date(timestamp).toDateString() === today;

const removed = update((db) => {
  const approvals = db.approvals.length;
  const artists = db.paidArtists?.length ?? 0;
  const cache = Object.keys(db.scoutCache ?? {}).length;

  db.approvals = db.approvals.filter((approval) => !isToday(approval.createdAt));
  if (db.paidArtists) {
    db.paidArtists = db.paidArtists.filter((artist) => !isToday(artist.at));
  }
  if (clearCache) db.scoutCache = {};

  return {
    approvals: approvals - db.approvals.length,
    artists: artists - (db.paidArtists?.length ?? 0),
    cache,
  };
});

console.log(`Removed ${removed.approvals} approvals and ${removed.artists} paid artist entries for ${today}.`);
if (clearCache) console.log(`Cleared ${removed.cache} scout cache entries.`);
