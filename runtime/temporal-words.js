// Runs after temporal.js and gives its errors the words that V8's own `Temporal` has, as far as we
// know them. What went wrong is always the same; only then does this look at why.
{
  const T = globalThis.Temporal;
  const { defineProperty, getOwnPropertyDescriptor, getOwnPropertyNames } = Object;
  const isObject = (v) => (typeof v === "object" && v !== null) || typeof v === "function";
  const DATE_LIMITS = "Date is not within ISO date time limits.", ENDED = "Parsing ended abruptly.", MORE = "Unexpected character found after parsing was completed.", INTEGER = "Expected finite integer.";
  const ARGUMENT = {
    PlainDate: "Date argument must be object or string.", PlainTime: "Time-like argument must be object or string", PlainDateTime: "DateTime argument must be object or string.",
    PlainYearMonth: "YearMonth argument must be object or string.", PlainMonthDay: "MonthDay argument must be object or string.", ZonedDateTime: "ZonedDateTime argument must be object or string.",
    Instant: "Instant argument must be Instant or string.", Duration: "Duration argument must be Duration or string.",
    zone: "Time zone must be string or ZonedDateTime object.", calendar: "Calendar must be string or calendared Temporal object.",
  };

  // ---- What is wrong with a text -----------------------------------------------------------------
  // A reader fails with the reason and otherwise returns what it saw.
  class Wrong {
    constructor(why) { this.why = why; }
  }
  const fail = (why) => { throw new Wrong(why); };
  const attempt = (f) => {
    try { return f(); } catch (e) {
      if (e instanceof Wrong) return e;
      throw e;
    }
  };
  const reader = (s) => {
    let i = 0;
    const digits = (n, what) => {
      let v = 0;
      for (let k = 0; k < n; k++, i++) {
        if (i >= s.length) fail(ENDED);
        if (!/[0-9]/.test(s[i])) fail(`Invalid character while parsing ${what} value.`);
        v = v * 10 + +s[i];
      }
      return v;
    };
    const r = {
      peek: () => s[i],
      take: (chars) => i < s.length && chars.includes(s[i]) && !!s[i++],
      year() {
        if (!s) fail(ENDED);
        if (!r.take("+-")) return digits(4, "year");
        const v = digits(6, "extended year");
        if (v === 0 && s[0] === "-") fail("Invalid character while parsing extended year value.");
        return s[0] === "-" ? -v : v;
      },
      month() {
        const v = digits(2, "month");
        return v < 1 || v > 12 ? fail("Parsed month value not in a valid range.") : v;
      },
      day: () => digits(2, "day"),
      hour(what = "hour") {
        const v = digits(2, what);
        return v > 23 ? fail("Invalid character while parsing hour value.") : v;
      },
      minutes() {
        const colon = r.take(":");
        if (!colon && !/[0-9]/.test(s[i] ?? "")) return;
        if (digits(2, "minute/second") > 59) fail("Invalid character while parsing minute/second value in (0, 59] range.");
        if (colon ? !r.take(":") : !/[0-9]/.test(s[i] ?? "")) return;
        if (digits(2, "minute/second") > 60) fail("Invalid character while parsing second value in (0, 60] range.");
        if (r.take(".,")) {
          digits(1, "fraction part");
          while (/[0-9]/.test(s[i] ?? "")) i++;
        }
      },
      // An offset and what stands in brackets.
      rest(seen) {
        if (r.take("Zz")) seen.utc = seen.offset = true;
        else if (r.take("+-")) {
          seen.offset = true;
          r.hour();
          r.minutes();
        }
        while (r.take("[")) {
          const from = i;
          while (i < s.length && s[i] !== "]") i++;
          if (i >= s.length) fail(from === i ? ENDED : "Invalid annotation close character.");
          const inside = s.slice(from, i++).replace(/^!/, "");
          if (inside.startsWith("u-ca=")) seen.calendar = true;
          else if (!inside.includes("=")) seen.zone = true;
        }
        if (i < s.length) fail(MORE);
        return seen;
      },
    };
    return r;
  };
  const dateTime = (s) => {
    const r = reader(s), y = r.year(), dash = r.take("-");
    if (!dash && r.peek() === undefined) fail(ENDED);
    const m = r.month();
    if (dash && !r.take("-")) fail("Invalid character while parsing date separator.");
    const d = r.day();
    if (d < 1 || d > new Date(Date.UTC(2000 + (((y % 400) + 400) % 400), m, 0)).getUTCDate()) fail("Parsed day value not in a valid range.");
    const seen = {};
    if (r.take("Tt ")) {
      seen.time = true;
      r.hour();
      r.minutes();
    }
    return r.rest(seen);
  };
  const time = (s) => {
    const r = reader(s);
    if (!s) fail(ENDED);
    r.take("Tt");
    r.hour();
    r.minutes();
    return r.rest({});
  };
  const yearMonth = (s) => {
    const r = reader(s);
    r.year();
    if (!r.take("-") && r.peek() === undefined) fail(ENDED);
    r.month();
    if (r.peek() !== undefined && r.peek() !== "[") fail(MORE);
  };
  const monthDay = (s) => {
    const r = reader(s);
    if (!s) fail(ENDED);
    if (/^[+-]/.test(s) && !s.startsWith("--")) fail("MonthDay must begin with a month or '--'");
    r.take("-");
    r.take("-");
    r.month();
    r.take("-");
    r.day();
    fail("MonthDay was not valid.");
  };
  const duration = (s) => {
    if (!s) return ENDED;
    const m = /^[+-]?P(.*)$/is.exec(s);
    if (!m) return "Invalid duration designator.";
    if (!m[1]) return ENDED;
    if (/^T$/i.test(m[1])) return "Invalid time duration designator.";
    const [date] = m[1].split(/T/i);
    const order = (date.match(/[A-Z]/gi) ?? []).map((c) => "YMWD".indexOf(c.toUpperCase()));
    if (order.some((x) => x < 0)) return ENDED;
    if (order.some((x, i) => i && x <= order[i - 1])) return "Invalid date duration part order.";
    if (/[.,]\d+[HM].*\d/i.test(m[1])) return MORE;
    return ENDED;
  };
  const trouble = (s, type) => {
    if (type === "Duration") return duration(s);
    if (type === "zone") return "Not a valid time zone string";
    if (type === "calendar") return "Invalid calendar string";
    const seen = attempt(() => dateTime(s));
    if (seen instanceof Wrong) {
      if (type === "PlainTime") {
        const own = attempt(() => time(s));
        return own instanceof Wrong ? own.why : /^\d{4}$/.test(s) ? "Time is ambiguous with MonthDay" : /^\d{4}-\d\d$/.test(s) ? "Time is ambiguous with YearMonth" : null;
      }
      const own = type === "PlainYearMonth" ? attempt(() => yearMonth(s)) : type === "PlainMonthDay" ? attempt(() => monthDay(s)) : seen;
      return own instanceof Wrong ? own.why : seen.why;
    }
    if (type === "Instant") return seen.offset ? DATE_LIMITS : "Required fields missing from Instant string.";
    if (type === "ZonedDateTime") return !seen.zone ? "Time zone annotation is required for parsing a zoned date time." : null;
    if (type === "PlainTime" && !seen.time) return "PlainTime can only be parsed from strings with a time component.";
    if (seen.utc) return type === "PlainTime" || type === "PlainYearMonth" ? MORE : type === "PlainMonthDay" ? "Parsed month value not in a valid range." : "UTC designator is not valid for DateTime parsing.";
    return seen.calendar ? "unknown calendar" : type === "PlainYearMonth" ? "Exceeded valid range." : DATE_LIMITS;
  };

  // ---- What is wrong with a call -----------------------------------------------------------------
  const CALENDAR_FIELDS = ["year", "month", "monthCode", "day", "era", "eraYear"], TIME_FIELDS = ["hour", "minute", "second", "millisecond", "microsecond", "nanosecond"];
  const has = (bag, names) => names.some((k) => bag[k] !== undefined);
  const lacks = (type, bag, method) => {
    if (method === "toPlainDate") return type === "PlainMonthDay" ? "PartialDate must contain a year or era/era_year fields" : "CalendarFields must contain a day field";
    switch (type) {
      case "PlainDate": return "Invalid PlainDate fields provided.";
      case "PlainTime": return "Must specify at least one time field.";
      case "PlainDateTime": return !has(bag, [...CALENDAR_FIELDS, ...TIME_FIELDS]) ? "PartialDateTime cannot be empty." : bag.year === undefined && bag.eraYear === undefined ? "Required year field is empty." : "Required day field is empty.";
      case "PlainYearMonth": return bag.year === undefined && bag.eraYear === undefined ? "Required year field is empty." : "Required month/monthCode field is empty.";
      case "PlainMonthDay": return "Required day field is empty.";
      case "ZonedDateTime": return bag.timeZone === undefined ? "Must specify time zone." : "Required day field is empty.";
      case "Duration": return "Did not provide any valid Duration fields.";
    }
    return null;
  };
  const NO_OPTIONS = {
    __proto__: null, round: "Must specify a roundTo parameter.", total: "Must specify a totalOf parameter", getTimeZoneTransition: "Must specify a direction parameter.", toPlainDate: "year argument must be an object." };
  const receiver = (v) => (!isObject(v) ? String(v) : Symbol.toStringTag in v ? Object.prototype.toString.call(v) : `#<${v.constructor?.name ?? "Object"}>`);
  // What the arguments of a method are read as.
  const readAs = (type, method) =>
    /^(add|subtract)$/.test(method) ? "Duration" : method === "withCalendar" ? "calendar" : type === "Now" || /^(withTimeZone|toZonedDateTime(ISO)?)$/.test(method) ? "zone" : method === "constructor" ? null : type;
  // V8 names some methods by others that share their code.
  const NAMES = {
    __proto__: null, "Temporal.PlainTime.prototype.round": "Temporal.PlainDateTime.prototype.round", "Temporal.ZonedDateTime.prototype.round": "Temporal.PlainDateTime.prototype.round",
    "Temporal.PlainDateTime.prototype.toString": "Temporal.DateTime.prototype.toString", "Temporal.ZonedDateTime.prototype.until": "Temporal.ZonedDateTime.prototype.since",
  };
  // The new message, or null for one we have no other words for.
  const words = (message, type, method, name, args, self) => {
    const T = "Temporal error: ", target = readAs(type, method);
    const say = (s) => (s === null ? null : T + s);
    let m;
    if (message === "Invalid calling context") return `Method ${name} called on incompatible receiver ${receiver(self)}`;
    if (message === "Cannot use valueOf") return `Do not use ${name}; use ${name.replace(/valueOf$/, "compare")} for comparison.`;
    if (method === "with" && (!isObject(args[0]) || message === "Invalid bag")) return say(type === "Duration" ? "Must provide a duration." : "Argument to with() must contain some date/time fields.");
    if ((m = /^Cannot parse: ([^]*)$/.exec(message))) return say(trouble(m[1] === "[object Object]" ? "x" : m[1], target));
    if ((m = /^Invalid bigint: ([^]*)$/.exec(message))) return `Cannot convert ${m[1]} to a BigInt`;
    if (/^Invalid string: /.test(message) && isObject(args[0]) && args[0].timeZone !== undefined) return say(ARGUMENT.zone);
    if (/^Invalid string: |^Cannot convert a Symbol/.test(message)) return say(target ? ARGUMENT[target] : "Calendar must be string.");
    if (/^Invalid TimeZone: \[object/.test(message)) return say(ARGUMENT.zone);
    if (/^Invalid time zone specified: /.test(message)) return say(target === "ZonedDateTime" && typeof args[0] === "string" ? "Unknown time zone identifier" : "Not a valid time zone string");
    if (message === "Invalid TimeZone offset") return say("Offsets could not be determined without disambiguation");
    if (/^Invalid Calendar: /.test(message)) return say(typeof args[0] === "string" && target !== "calendar" ? "unknown calendar" : "Invalid calendar string");
    if (/^Non-(finite|integer) /.test(message)) return say(INTEGER);
    if (/^Non-positive /.test(message)) return say("Expected positive integer.");
    if (message === "Cannot mix duration signs") return say("Duration was not valid.");
    if (message === "Out-of-bounds duration") return say("Duration field out of range.");
    if (message === "Out-of-bounds date") return say(method === "fromEpochMilliseconds" ? INTEGER : DATE_LIMITS);
    if (message === "Mismatching month/monthCode") return say("Month does not match monthCode.");
    if ((m = /^Invalid monthCode: (.*)$/.exec(message))) return say(/^M\d\dL?$/.test(m[1]) ? "MonthCode was not valid for the current calendar." : "Month code out of range.");
    if (message === "smallestUnit > largestUnit") return say("smallestUnit is larger than largestUnit.");
    if (message === "Required smallestUnit or largestUnit") return say("smallestUnit and largestUnit cannot both be None.");
    if (message === "Missing relativeTo") return say(method === "round" ? "largestUnit when rounding Duration was not the largest provided unit" : "");
    if (/^Invalid roundingIncrement: /.test(message)) return say("dividend is not divisible by roundingIncrement");
    if (/^Invalid fractionalSecondDigits: /.test(message)) return "fractionalSecondDigits value is out of range.";
    if ((m = /^Missing (smallestUnit|unit)$/.exec(message))) return `Value undefined out of range for ${NAMES[name] ?? name} options property ${m[1]}`;
    if (/^Invalid unit: years?;/.test(message) && target === "Duration") return say(type === "Duration" ? "Largest unit cannot be a calendar unit when adding two durations." : "Largest unit cannot be a date unit");
    if (/^No valid fields: /.test(message)) return say(method === "with" ? (type === "PlainTime" ? "Must specify at least one time field." : type === "Duration" ? lacks(type, args[0], method) : "Must specify at least one calendar field.") : lacks(target, args.find(isObject) ?? {}, method));
    if (/^Missing (year|month\/monthCode|day|timeZone)$/.test(message)) return say(lacks(target, args.find(isObject) ?? {}, method));
    if (message === "Invalid object") return NO_OPTIONS[method] && !isObject(args[0]) ? say(NO_OPTIONS[method]) : "invalid_argument";
    if ((m = /^Invalid (\w+): ([^]*?); must be /.exec(message))) {
      const [, field, value] = m;
      if (method === "constructor") return say(type === "PlainTime" || TIME_FIELDS.includes(field) ? "Invalid time" : "Invalid ISO date.");
      if (field === "month") return say(typeof args[0] === "string" ? trouble(args[0], target) : args[0]?.monthCode !== undefined ? "MonthCode was not valid for the current calendar." : "Month out of range.");
      if (field === "day") return say(typeof args[0] === "string" ? trouble(args[0], target) : "day value is not in a valid range.");
      if (TIME_FIELDS.includes(field)) return say(typeof args[0] === "string" ? trouble(args[0], target) : "Invalid time provided");
      if (/Unit$/.test(field) && /^(day|week|month|year)s?$/.test(value)) return say("Found date unit, expect time unit");
      return `Value ${value} out of range for ${NAMES[name] ?? name} options property ${field}`;
    }
    return null;
  };

  const guarded = (f, type, method, name) =>
    new Proxy(f, {
      apply(f, self, args) {
        if (method === "constructor") throw new TypeError(`Method invoked on an object that is not Temporal.${type}.`);
        try { return Reflect.apply(f, self, args); } catch (e) { throw reworded(e, type, method, name, args, self); }
      },
      construct(f, args, as) {
        try { return Reflect.construct(f, args, as === T[type] ? f : as); } catch (e) { throw reworded(e, type, method, name, args); }
      },
    });
  const reworded = (e, type, method, name, args, self) => {
    if (e instanceof RangeError || e instanceof TypeError) {
      try {
        const said = words(e.message, type, method, name, args, self);
        if (said !== null) e.message = said;
      } catch {}
    }
    return e;
  };
  const guard = (on, type, prefix) => {
    for (const k of getOwnPropertyNames(on)) {
      const d = getOwnPropertyDescriptor(on, k);
      if (!d.configurable || k === "constructor") continue;
      if (typeof d.value === "function") d.value = guarded(d.value, type, k, prefix + k);
      else if (d.get) d.get = guarded(d.get, type, k, prefix + k);
      else continue;
      defineProperty(on, k, d);
    }
  };
  guard(T.Now, "Now", "Temporal.Now.");
  for (const type of getOwnPropertyNames(T).filter((k) => typeof T[k] === "function")) {
    const C = T[type], d = getOwnPropertyDescriptor(T, type);
    guard(C, type, `Temporal.${type}.`);
    guard(C.prototype, type, `Temporal.${type}.prototype.`);
    d.value = guarded(C, type, "constructor", `Temporal.${type}`);
    defineProperty(T, type, d);
    defineProperty(C.prototype, "constructor", { ...getOwnPropertyDescriptor(C.prototype, "constructor"), value: d.value });
  }
}
