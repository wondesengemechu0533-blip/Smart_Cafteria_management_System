const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');
const {
  getEthiopiaDateParts,
  ethiopiaDateAt,
  getShiftDisplayStatus,
} = require('../src/utils/kitchenShifts');

const storage = [];
const staff = [{ _id: 'chef-1' }];
const userStub = {
  find() {
    return { select: async () => staff };
  },
};
const shiftStub = {
  find(filter) {
    return {
      select: async () => storage.filter((shift) =>
        filter.staffId.$in.includes(shift.staffId) &&
        shift.startTime >= filter.startTime.$gte &&
        shift.startTime < filter.startTime.$lt
      ),
    };
  },
  async updateOne({ _id }, { $set }) {
    const shift = storage.find((row) => row._id === _id);
    Object.assign(shift, $set);
  },
  async insertMany(rows) {
    storage.push(...rows.map((row, i) => ({ ...row, _id: `new-${storage.length + i}` })));
  },
};

const originalLoad = Module._load;
Module._load = function (request) {
  if (request === '../models/KitchenShift') return shiftStub;
  if (request === '../models/User') return userStub;
  return originalLoad.apply(this, arguments);
};
const seederPath = require.resolve('../src/utils/kitchenShifts');
delete require.cache[seederPath];
let seeder;
try {
  seeder = require(seederPath);
} finally {
  Module._load = originalLoad;
}

const localDate = (dayOffset, hour) => {
  const parts = getEthiopiaDateParts();
  const day = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + dayOffset));
  const dateParts = {
    year: day.getUTCFullYear(),
    month: day.getUTCMonth() + 1,
    day: day.getUTCDate(),
  };
  const date = ethiopiaDateAt(dateParts, hour);
  return date;
};

(async () => {
  const { SHIFT_WINDOWS, ensureDefaultKitchenShifts } = seeder;
  assert.deepStrictEqual(SHIFT_WINDOWS, [
    { shiftType: 'morning', startHour: 8, endHour: 12 },
    { shiftType: 'afternoon', startHour: 12, endHour: 17 },
    { shiftType: 'evening', startHour: 17, endHour: 22 },
  ]);

  await ensureDefaultKitchenShifts();
  assert.strictEqual(storage.length, 21, 'should seed 3 shifts for each of 7 days');

  const todayKey = (date) => {
    const parts = getEthiopiaDateParts(date);
    return `${parts.year}-${parts.month}-${parts.day}`;
  };
  const today = storage.filter((shift) => todayKey(shift.startTime) === todayKey(new Date()));
  assert.deepStrictEqual(
    today.map((shift) => [
      shift.shiftType,
      getEthiopiaDateParts(shift.startTime).hour,
      getEthiopiaDateParts(shift.endTime).hour,
      shift.status.toUpperCase(),
    ]),
    [
      ['morning', 8, 12, 'SCHEDULED'],
      ['afternoon', 12, 17, 'SCHEDULED'],
      ['evening', 17, 22, 'SCHEDULED'],
    ],
    "today's fixed shifts must all be created even when a shift has already started or ended"
  );

  await ensureDefaultKitchenShifts();
  assert.strictEqual(storage.length, 21, 'restarting must not create duplicate shifts');

  const todayMorning = storage.find((shift) =>
    shift.shiftType === 'morning' && todayKey(shift.startTime) === todayKey(new Date())
  );
  const todayAfternoon = storage.find((shift) =>
    shift.shiftType === 'afternoon' && todayKey(shift.startTime) === todayKey(new Date())
  );
  const todayEvening = storage.find((shift) =>
    shift.shiftType === 'evening' && todayKey(shift.startTime) === todayKey(new Date())
  );

  todayMorning.status = 'active';
  todayAfternoon.startTime = localDate(0, 12);
  todayAfternoon.endTime = localDate(0, 16);
  todayEvening.startTime = localDate(0, 16);
  todayEvening.endTime = localDate(0, 20);
  await ensureDefaultKitchenShifts();

  assert.strictEqual(todayMorning.status, 'active', 'seeding must not perform status transitions');
  assert.strictEqual(getEthiopiaDateParts(todayAfternoon.startTime).hour, 12);
  assert.strictEqual(getEthiopiaDateParts(todayAfternoon.endTime).hour, 17);
  assert.strictEqual(getEthiopiaDateParts(todayEvening.startTime).hour, 17);
  assert.strictEqual(getEthiopiaDateParts(todayEvening.endTime).hour, 22);

  const frontendPath = path.join(__dirname, '../../Frontend/src/pages/kitchen/schedule.js');
  const frontend = fs.readFileSync(frontendPath, 'utf8');
  assert.match(frontend, /hour12:\s*true/, 'shift times must render with AM/PM');
  assert.match(frontend, /timeZone:\s*'Africa\/Addis_Ababa'/, 'times must render in Ethiopia local time');
  assert.match(frontend, /statusBadge\(getShiftDisplayStatus\(s\)\)/, 'cards must display calculated statuses');
  assert.match(frontend, /setInterval\(renderCurrentShift,\s*30000\)/, 'cards must update LIVE status every 30 seconds');
  const frontendStatusSource = frontend.match(/function getShiftDisplayStatus\(shift, now = Date\.now\(\)\) \{[\s\S]*?\n\}/);
  assert.ok(frontendStatusSource, 'frontend status calculator must exist');
  const frontendGetStatus = vm.runInNewContext(`(${frontendStatusSource[0]})`);

  const timedShifts = SHIFT_WINDOWS.map((window) => {
    const parts = getEthiopiaDateParts(new Date('2026-10-25T05:00:00Z'));
    return {
      shiftType: window.shiftType,
      startTime: ethiopiaDateAt(parts, window.startHour),
      endTime: ethiopiaDateAt(parts, window.endHour),
      status: 'scheduled',
    };
  });
  const atEthiopia = (hour, minute = 0) => ethiopiaDateAt(
    getEthiopiaDateParts(new Date('2026-10-25T05:00:00Z')),
    hour,
    minute
  );
  const statusesAt = (hour, minute = 0) => timedShifts.map((shift) =>
    getShiftDisplayStatus(shift, atEthiopia(hour, minute))
  );
  const frontendStatusesAt = (hour, minute = 0) => timedShifts.map((shift) =>
    frontendGetStatus(shift, atEthiopia(hour, minute).getTime())
  );
  assert.deepStrictEqual(statusesAt(7, 59), ['scheduled', 'scheduled', 'scheduled']);
  assert.deepStrictEqual(statusesAt(8), ['live', 'scheduled', 'scheduled']);
  assert.deepStrictEqual(statusesAt(11, 59), ['live', 'scheduled', 'scheduled']);
  assert.deepStrictEqual(statusesAt(12), ['completed', 'live', 'scheduled']);
  assert.deepStrictEqual(statusesAt(16, 59), ['completed', 'live', 'scheduled']);
  assert.deepStrictEqual(statusesAt(17), ['completed', 'completed', 'live']);
  assert.deepStrictEqual(statusesAt(21, 59), ['completed', 'completed', 'live']);
  assert.deepStrictEqual(statusesAt(22), ['completed', 'completed', 'completed']);
  assert.deepStrictEqual(frontendStatusesAt(7, 59), ['scheduled', 'scheduled', 'scheduled']);
  assert.deepStrictEqual(frontendStatusesAt(8), ['live', 'scheduled', 'scheduled']);
  assert.deepStrictEqual(frontendStatusesAt(11, 59), ['live', 'scheduled', 'scheduled']);
  assert.deepStrictEqual(frontendStatusesAt(12), ['scheduled', 'live', 'scheduled']);
  assert.deepStrictEqual(frontendStatusesAt(16, 59), ['scheduled', 'live', 'scheduled']);
  assert.deepStrictEqual(frontendStatusesAt(17), ['scheduled', 'scheduled', 'live']);
  assert.deepStrictEqual(frontendStatusesAt(21, 59), ['scheduled', 'scheduled', 'live']);
  assert.deepStrictEqual(frontendStatusesAt(22), ['scheduled', 'scheduled', 'scheduled']);
  const existingStatusShift = { ...timedShifts[0], operationalStatus: 'cancelled' };
  assert.strictEqual(frontendGetStatus(existingStatusShift, atEthiopia(7, 59).getTime()), 'cancelled');
  assert.strictEqual(frontendGetStatus(existingStatusShift, atEthiopia(8).getTime()), 'live');
  assert.strictEqual(frontendGetStatus(existingStatusShift, atEthiopia(12).getTime()), 'cancelled');

  console.log('Kitchen fixed shift tests passed.');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
