// What an app does with `Temporal`.
import { query } from "./_generated/server";
const T: any = (globalThis as any).Temporal;
const tests: Record<string, () => any> = {
  tags: () => [String(T), ...Object.getOwnPropertyNames(T).sort().map((k) => `${k}:${typeof T[k]}:${T[k].length ?? ""}`)],
  now: () => [T.Now.instant().epochMilliseconds === Date.now(), T.Now.timeZoneId(), T.Now.plainDateISO().toString() === new Date().toISOString().slice(0, 10), T.Now.plainDateTimeISO().toZonedDateTime("UTC").epochMilliseconds === Date.now()],
  date: () => { const d = T.PlainDate.from("2024-02-29"); return [String(d), d.dayOfWeek, d.dayOfYear, d.weekOfYear, d.yearOfWeek, d.daysInMonth, d.inLeapYear, d.monthCode, d.calendarId, JSON.stringify({ d })]; },
  arithmetic: () => { const d = T.PlainDate.from("2024-01-31"); return [d.add({ months: 1 }), d.subtract({ years: 1, days: 3 }), d.with({ day: 5 }), d.until("2025-03-01"), d.until("2025-03-01", { largestUnit: "year" }), d.since("2020-01-01", { largestUnit: "month" })].map(String); },
  time: () => { const t = T.PlainTime.from("23:59:59.123456789"); return [t, t.add({ minutes: 1 }), t.round("second"), t.round({ smallestUnit: "minute", roundingIncrement: 15 }), t.with({ hour: 1 }), t.until("12:00")].map(String); },
  dateTime: () => { const t = T.PlainDateTime.from("2024-06-30T23:59:59"); return [t, t.add({ seconds: 1 }), t.toPlainDate(), t.toPlainTime(), t.round("hour"), t.toString({ smallestUnit: "minute" })].map(String); },
  zoned: () => { const z = T.ZonedDateTime.from("2024-03-10T01:30[America/New_York]"); return [z, z.add({ hours: 1 }), z.add({ days: 1 }), z.startOfDay(), z.withTimeZone("Asia/Tokyo"), z.offset, z.hoursInDay, z.getTimeZoneTransition("next"), z.toInstant()].map(String); },
  instant: () => { const i = T.Instant.from("2024-01-01T00:00:00.123456789+02:00"); return [String(i), i.epochMilliseconds, String(i.epochNanoseconds), String(i.round("second")), String(i.until("2024-01-02T00:00Z", { largestUnit: "hour" })), i.toString({ timeZone: "Europe/Paris", fractionalSecondDigits: 3 })]; },
  duration: () => { const d = T.Duration.from("P1Y2M3DT4H5M6.789S"); return [String(d), String(d.negated()), String(T.Duration.from({ hours: 50 }).round({ largestUnit: "day" })), T.Duration.from({ minutes: 90 }).total("hour"), T.Duration.compare({ hours: 1 }, { minutes: 61 }), d.blank, d.sign]; },
  compare: () => [T.PlainDate.compare("2020-01-01", "2020-01-02"), T.PlainDate.from("2020-01-01").equals("2020-01-01"), T.Instant.compare("2020-01-01T00:00Z", "2020-01-01T00:00+01:00")],
  months: () => [T.PlainYearMonth.from("2024-02"), T.PlainYearMonth.from("2024-02").add({ months: 11 }), T.PlainMonthDay.from("02-29"), T.PlainMonthDay.from("02-29").toPlainDate({ year: 2023 })].map(String),
  calendars: () => ["hebrew", "japanese", "islamic-civil", "chinese"].map((c) => { const d = T.PlainDate.from("2024-04-10").withCalendar(c); return [d.year, d.month, d.monthCode, d.day, d.era ?? null, String(d)].join(" "); }),
  fromDate: () => [String((new Date(86400000) as any).toTemporalInstant()), String(new Date(T.Instant.from("1970-01-02T00:00Z").epochMilliseconds).toISOString())],
  locale: () => [T.PlainDate.from("2024-02-29").toLocaleString("en-US"), T.PlainDateTime.from("2024-02-29T13:00").toLocaleString("de-DE"), new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" }).format(T.Instant.from("2024-02-29T00:00Z") as any)],
  formatter: () => [Object.prototype.toString.call(Intl.DateTimeFormat("en")), new Intl.DateTimeFormat("en-US", { timeZone: "UTC" }).format(new Date(0)), Intl.DateTimeFormat.name, Intl.DateTimeFormat.length, new Intl.DateTimeFormat() instanceof Intl.DateTimeFormat],
};
const wrong: Record<string, () => any> = {
  day: () => T.PlainDate.from("2020-02-30"), month: () => T.PlainDate.from("2020-13-01"), text: () => T.PlainDate.from("yesterday"), empty: () => T.PlainDate.from(""), number: () => T.PlainDate.from(5), nothing: () => T.PlainDate.from(),
  bag: () => T.PlainDate.from({ year: 2020 }), reject: () => T.PlainDate.from({ year: 2020, month: 2, day: 30 }, { overflow: "reject" }), overflow: () => T.PlainDate.from("2020-01-01", { overflow: "nope" }),
  hour: () => T.PlainTime.from("25:00"), time: () => T.PlainTime.from("noon"), zone: () => T.ZonedDateTime.from("2020-01-01T00:00[Mars/Base]"), noZone: () => T.ZonedDateTime.from("2020-01-01T00:00"), offset: () => T.ZonedDateTime.from("2020-01-01T00:00+05:00[UTC]"),
  instant: () => T.Instant.from("2020-01-01"), duration: () => T.Duration.from("1 hour"), signs: () => T.Duration.from({ hours: 1, minutes: -1 }), noUnits: () => T.Duration.from({}), fraction: () => new T.Duration(1.5), call: () => T.PlainDate(2020, 1, 1),
  valueOf: () => T.PlainDate.from("2020-01-01") < T.PlainDate.from("2020-01-02"), range: () => new T.PlainDate(300000, 1, 1), calendar: () => T.PlainDate.from("2020-01-01").withCalendar("nope"), unit: () => T.Duration.from({ hours: 1 }).round("fortnight"), relative: () => T.Duration.from({ months: 1 }).total("day"),
};
const seen = (f: () => any) => { try { const v = f(); return typeof v === "object" && !Array.isArray(v) ? String(v) : v; } catch (e: any) { return `throws ${e.name}: ${e.message}`; } };
const run = (all: Record<string, () => any>) => Object.fromEntries(Object.entries(all).map(([k, f]) => [k, seen(f)]));
export const uses = query({ args: {}, handler: async () => run(tests) });
export const mistakes = query({ args: {}, handler: async () => run(wrong) });

const kinds = ["PlainDate", "PlainTime", "PlainDateTime", "PlainYearMonth", "PlainMonthDay", "ZonedDateTime", "Instant", "Duration"];
const strings = ["", "x", "2020", "2020-1", "2020-01", "2020-00-01", "2020-13-01", "2020-01-00", "2020-01-32","2020-02-30", "2020-01-01x", "20200101", "2020-01-01T", "2020-01-01Tx", "2020-01-01T24:00", "2020-01-01T10:60", "2020-01-01T10:10:61","2020-01-01T10:1", "2020-01-01T10:10:10.x", "2020-01-01T10:10[", "2020-01-01T10:10[UTC", "2020-01-01[u-ca=nope]", "2020-01-01T10:10Z", "2020-01-01T10:10Z[UTC]", "2020-01-01T10:10+05", "2020-01-01T10:10+5[UTC]","10:10","10:60","1010","T10","P","P1","P1X","PT","P1M1Y","PT1.5.5S","PT1.5H1M","1 hour","-P1D", "-000000-01-01", "20-01-01", "2020-01-01 10:10", "2020/01/01", "2020-W01-1", "--02-30","02-30","13-01","2020-01-01T10:10+25:00[UTC]", "2020-01-01T10:10[Mars/Base]"];
export const texts = query({ args: {}, handler: async () => run(Object.fromEntries(kinds.flatMap((k) => strings.map((s) => [`${k} ${JSON.stringify(s)}`, () => String(T[k].from(s))])))) });
