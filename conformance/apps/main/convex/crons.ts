import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";
const crons = cronJobs();
crons.interval("every second", { seconds: 1 }, internal.more.mark, { name: "cron" });
crons.daily("daily", { hourUTC: 3, minuteUTC: 15 }, internal.more.mark, { name: "daily" });
crons.cron("weekday", "0 9 * * 1-5", internal.more.mark, { name: "weekday" });
export default crons;
