const KitchenShift = require('../models/KitchenShift');
const User = require('../models/User');

/**
 * Default daily shift windows in Ethiopia local time.
 */
const SHIFT_WINDOWS = [
  { shiftType: 'morning', startHour: 8, endHour: 12 },
  { shiftType: 'afternoon', startHour: 12, endHour: 17 },
  { shiftType: 'evening', startHour: 17, endHour: 22 },
];
const ETHIOPIA_TIME_ZONE = 'Africa/Addis_Ababa';

function getEthiopiaDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: ETHIOPIA_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  return Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]));
}

function ethiopiaDateAt(parts, hour = 0, minute = 0) {
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, hour - 3, minute));
}

function getEthiopiaDayRange(date = new Date()) {
  const parts = getEthiopiaDateParts(date);
  const start = ethiopiaDateAt(parts);
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + 1);
  return { parts, start, end };
}

function getShiftDisplayStatus(shift, now = new Date()) {
  const start = new Date(shift.startTime).getTime();
  const end = new Date(shift.endTime).getTime();
  const current = new Date(now).getTime();
  if (current < start) return 'scheduled';
  if (current < end) return 'live';
  return 'completed';
}

/**
 * Auto-seed default weekly shifts for active kitchen staff so the
 * Preparation Schedule page always displays current data.
 *
 * Runs at every backend startup and is idempotent. For TODAY .. TODAY+6 it
 * inserts missing shifts and corrects the times of existing default shifts.
 * Past shifts are still seeded, and existing clock status is retained.
 *
 * The old version ran only once ("if any shifts exist, skip"), so after a
 * week the schedule page showed zero stats, an empty Upcoming table, and a
 * Current Shift card pointing at long-finished shifts.
 */
async function ensureDefaultKitchenShifts() {
  const now = new Date();

  // Active kitchen staff (role is stored canonicalised as 'kitchen').
  const activeStaff = await User.find({
    role: { $regex: '^kitchen', $options: 'i' },
    status: 'ACTIVE',
    isActive: { $ne: false },
  }).select('_id name');

  if (!activeStaff.length) return;

  // Existing shifts inside the rolling 7-day window are keyed so missing
  // entries can be inserted without resetting their operational status.
  const { parts, start: windowStart } = getEthiopiaDayRange(now);
  const windowEnd = new Date(windowStart);
  windowEnd.setUTCDate(windowEnd.getUTCDate() + 7);

  const existing = await KitchenShift.find({
    staffId: { $in: activeStaff.map((m) => m._id) },
    startTime: { $gte: windowStart, $lt: windowEnd },
  }).select('_id staffId shiftType startTime endTime');

  const existingByKey = new Map();
  for (const shift of existing) {
    const shiftDate = getEthiopiaDateParts(shift.startTime);
    const dateKey = `${shiftDate.year}-${shiftDate.month}-${shiftDate.day}`;
    const key = `${shift.staffId}|${String(shift.shiftType || '').toLowerCase()}|${dateKey}`;
    if (!existingByKey.has(key)) existingByKey.set(key, shift);
  }

  const created = [];
  let corrected = 0;
  for (const member of activeStaff) {
    for (let day = 0; day < 7; day++) {
      const dayBase = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + day));
      const dayParts = {
        year: dayBase.getUTCFullYear(),
        month: dayBase.getUTCMonth() + 1,
        day: dayBase.getUTCDate(),
      };
      const dayKey = `${dayParts.year}-${dayParts.month}-${dayParts.day}`;

      for (const win of SHIFT_WINDOWS) {
        const key = `${member._id}|${win.shiftType}|${dayKey}`;
        const start = ethiopiaDateAt(dayParts, win.startHour);
        const end = ethiopiaDateAt(dayParts, win.endHour);

        const existingShift = existingByKey.get(key);
        if (existingShift) {
          if (
            new Date(existingShift.startTime).getTime() !== start.getTime() ||
            new Date(existingShift.endTime).getTime() !== end.getTime()
          ) {
            await KitchenShift.updateOne(
              { _id: existingShift._id },
              { $set: { startTime: start, endTime: end } }
            );
            corrected += 1;
          }
          continue;
        }

        created.push({
          staffId: member._id,
          shiftType: win.shiftType,
          startTime: start,
          endTime: end,
          status: 'scheduled',
        });
      }
    }
  }

  if (created.length > 0) {
    await KitchenShift.insertMany(created);
    console.log(`📅 Kitchen shifts rolled forward: ${created.length} shift(s) created for the next 7 days`);
  }

  if (corrected > 0) {
    console.log(`📅 Kitchen shift times corrected: ${corrected} shift(s)`);
  }
}

module.exports = {
  ETHIOPIA_TIME_ZONE,
  SHIFT_WINDOWS,
  getEthiopiaDateParts,
  getEthiopiaDayRange,
  ethiopiaDateAt,
  getShiftDisplayStatus,
  ensureDefaultKitchenShifts,
};
