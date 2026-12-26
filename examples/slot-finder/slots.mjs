function findFreeSlots(work, busy, options = {}) {
  function parseTime(value) {
    if (typeof value !== "string") {
      throw new TypeError("时间必须是 HH:mm 格式的字符串");
    }

    const match = /^(\d{2}):(\d{2})$/.exec(value);
    if (!match) {
      throw new TypeError("时间格式必须为 HH:mm");
    }

    const hour = Number(match[1]);
    const minute = Number(match[2]);

    if (hour > 24 || minute > 59 || (hour === 24 && minute !== 0)) {
      throw new RangeError("时间超出单日范围，24:00 仅可作为结束时间");
    }

    return hour * 60 + minute;
  }

  function formatTime(value) {
    const hour = Math.floor(value / 60);
    const minute = value % 60;
    return String(hour).padStart(2, "0") + ":" + String(minute).padStart(2, "0");
  }

  function parseInterval(interval, name) {
    if (
      interval === null ||
      typeof interval !== "object" ||
      Array.isArray(interval)
    ) {
      throw new TypeError(name + " 必须是 { start, end } 区间对象");
    }

    const start = parseTime(interval.start);
    const end = parseTime(interval.end);

    if (start >= end) {
      throw new RangeError(name + " 的开始时间必须早于结束时间");
    }

    return { start, end };
  }

  if (
    work === null ||
    typeof work !== "object" ||
    Array.isArray(work)
  ) {
    throw new TypeError("work 必须是 { start, end } 区间对象");
  }

  const parsedWork = parseInterval(work, "work");

  if (!Array.isArray(busy)) {
    throw new TypeError("busy 必须是区间对象数组");
  }

  const parsedBusy = busy.map((interval, index) =>
    parseInterval(interval, "busy[" + index + "]")
  );

  let minDurationMinutes = 30;

  if (options !== undefined && options !== null) {
    if (typeof options !== "object" || Array.isArray(options)) {
      throw new TypeError("options 必须是对象");
    }

    if (options.minDurationMinutes !== undefined) {
      minDurationMinutes = options.minDurationMinutes;

      if (typeof minDurationMinutes !== "number") {
        throw new TypeError("minDurationMinutes 必须是非负有限整数");
      }

      if (
        !Number.isFinite(minDurationMinutes) ||
        !Number.isInteger(minDurationMinutes) ||
        minDurationMinutes < 0
      ) {
        throw new RangeError("minDurationMinutes 必须是非负有限整数");
      }
    }
  } else if (options === null) {
    throw new TypeError("options 必须是对象");
  }

  const clippedBusy = [];

  for (const interval of parsedBusy) {
    const start = Math.max(interval.start, parsedWork.start);
    const end = Math.min(interval.end, parsedWork.end);

    if (start < end) {
      clippedBusy.push({ start, end });
    }
  }

  clippedBusy.sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    return a.end - b.end;
  });

  const mergedBusy = [];

  for (const interval of clippedBusy) {
    const last = mergedBusy[mergedBusy.length - 1];

    if (!last || interval.start > last.end) {
      mergedBusy.push({ start: interval.start, end: interval.end });
    } else if (interval.end > last.end) {
      last.end = interval.end;
    }
  }

  const freeSlots = [];
  let cursor = parsedWork.start;

  for (const interval of mergedBusy) {
    if (interval.start > cursor) {
      freeSlots.push({ start: cursor, end: interval.start });
    }

    cursor = Math.max(cursor, interval.end);
  }

  if (cursor < parsedWork.end) {
    freeSlots.push({ start: cursor, end: parsedWork.end });
  }

  return freeSlots
    .filter(slot => slot.end - slot.start >= minDurationMinutes)
    .map(slot => ({
      start: formatTime(slot.start),
      end: formatTime(slot.end),
      durationMinutes: slot.end - slot.start
    }));
}

export { findFreeSlots };
