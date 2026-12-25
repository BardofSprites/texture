// What Pi's schedule_task tool (pi/schedule.mjs) asks of the scheduler: turns its words into a task, and the answer into
// words for Pi and details for the card in the chat (scheduleCard in scheduled.js).
const { momentOf, validZone } = require('./schedule-times.js');

const scheduleQuestion = 'texture:schedule';
const dayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const minute = 60_000;

function clock(t, zone) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(t) + ' (' + zone + ')';
}
// The one time given, as schedule-times.js has it; null when there is none.
function whenOf({ in_minutes, at, time, days, every_hours }, now, zone) {
  const given = [in_minutes, at, time, every_hours].filter(v => v != null).length;
  if (!given) { if (days != null) throw Error('days needs a time.'); return null; }
  if (given > 1) throw Error('Give only one of in_minutes, at, time and every_hours.');
  if (days != null && time == null) throw Error('days goes only with time.');
  if (in_minutes != null) {
    if (!Number.isFinite(in_minutes) || in_minutes <= 0) throw Error('in_minutes must be more than 0.');
    return { type: 'once', at: now + Math.round(in_minutes * minute) };
  }
  if (at != null) {
    const [, y, mo, d, h, mi] = (/^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::\d\d)?$/.exec(at) ?? []).map(Number);
    const wall = Date.UTC(y, mo - 1, d, h, mi), back = new Date(wall);
    if (!(back.getUTCMonth() === mo - 1 && back.getUTCDate() === d && h < 24 && mi < 60)) throw Error('at must be a local date and time such as 2026-05-01T09:00, without a time zone.');
    const moment = momentOf(wall, zone);
    if (moment <= now) throw Error('That time has passed. It is ' + clock(now, zone) + ' now.');
    return { type: 'once', at: moment };
  }
  if (every_hours != null) return { type: 'hours', every: every_hours };
  if (days == null || (Array.isArray(days) && new Set(days).size === 7)) return { type: 'daily', time };
  if (!Array.isArray(days) || !days.length || days.some(day => !dayNames.includes(day))) throw Error('days takes ' + dayNames.join(', ') + '.');
  return { type: 'days', time, days: days.map(day => dayNames.indexOf(day)) };
}
function repeatText({ when }) {
  if (when.type === 'once') return 'once';
  if (when.type === 'hours') return 'every ' + when.every + ' h';
  return (when.type === 'daily' ? 'daily' : when.days.map(d => dayNames[d]).join(', ')) + ' at ' + when.time;
}

// schedule: createScheduler(). chat: { cwd, session, zone, unattended } of the chat that asks. alwaysOn: whether tasks run
// without Texture open. Resolves { text, details }; throws what is wrong, in words for Pi.
async function runScheduleTool(schedule, params, chat, { alwaysOn, now = Date.now }) {
  const zone = validZone(chat.zone) ? chat.zone : Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const { action, id } = params ?? {};
  const here = () => schedule.list().filter(task => task.cwd === chat.cwd);
  const find = () => { const task = here().find(t => t.id === id); if (!task) throw Error('No task of this project has that id. Use action list.'); return task; };
  const line = task => '"' + task.name + '" (id ' + task.id + '): ' + repeatText(task) + (task.chat ? ', a reminder in ' + (task.chat === chat.session ? 'this chat' : 'another chat') : '') +
    (task.next ? ', next ' + clock(task.next, zone) : ', off');
  const fields = ({ id, name, prompt, cwd, model, when, zone, chat, enabled }) => ({ id, name, prompt, cwd, model, when, zone, ...(chat ? { chat } : {}), enabled });
  const shown = ({ id, name, when, zone, next, chat }) => ({ id, name, when, zone, next, reminder: !!chat });
  if (action === 'list') {
    const tasks = here();
    return { text: 'It is ' + clock(now(), zone) + '.\n' + (tasks.map(task => '- ' + line(task) + '\n  Prompt: ' + task.prompt.replace(/\s+/g, ' ').slice(0, 300)).join('\n') || 'This project has no scheduled tasks.'), details: { action } };
  }
  // A run that could schedule more runs might never stop doing so.
  if (chat.unattended) throw Error('A scheduled run or a reminder cannot change the schedule. Tell the user what you would have scheduled.');
  const note = alwaysOn ? '' : ' Tasks run only while Texture is open on this device.';
  if (action === 'create') {
    const when = whenOf(params, now(), zone);
    if (!when) throw Error('Say when: in_minutes, at, time or every_hours.');
    if (params.in_this_chat && !chat.session) throw Error('This chat is not saved, so a reminder cannot come back to it.');
    const made = await schedule.save({ name: params.name, prompt: params.prompt, cwd: chat.cwd, model: null, when, zone, ...(params.in_this_chat ? { chat: chat.session } : {}) });
    const task = schedule.list().find(t => t.id === made);
    return { text: 'Scheduled ' + line(task) + '.' + note, details: { action, task: shown(task) } };
  }
  if (action === 'update') {
    const before = find(), when = whenOf(params, now(), zone);
    if (![params.name, params.prompt, when, params.enabled].some(v => v != null)) throw Error('Say what to change.');
    if (when || params.name != null || params.prompt != null) {
      await schedule.save({ ...before, ...(params.name != null ? { name: params.name } : {}), ...(params.prompt != null ? { prompt: params.prompt } : {}), ...(when ? { when, zone } : {}) });
    }
    if (params.enabled != null) await schedule.switch(id, params.enabled);
    const task = find();
    return { text: 'Changed ' + line(task) + '.' + note, details: { action, task: shown(task), before: fields(before) } };
  }
  if (action === 'delete') {
    const before = find();
    await schedule.remove(id);
    return { text: 'Deleted "' + before.name + '".', details: { action, task: shown(before), before: fields(before) } };
  }
  throw Error('Unknown action.');
}

module.exports = { scheduleQuestion, runScheduleTool };
