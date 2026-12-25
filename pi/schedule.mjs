// Texture's scheduling tool: lets Pi add, change and remove scheduled tasks and reminders when you ask for them in a
// chat. Like the visualizer, Texture loads it only when it starts Pi itself. Texture keeps the tasks: the call goes to
// it as a question over RPC, which it answers instead of showing (scheduleQuestion in schedule-tool.cjs).
const question = 'texture:schedule';
const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export default function (pi) {
  pi.registerTool({
    name: 'schedule_task',
    label: 'Schedule',
    description: 'Creates, lists, changes or deletes scheduled tasks and reminders in Texture. A task runs its prompt at set times, each time in a new chat ' +
      'in this project that knows nothing of this one, so its prompt must say everything needed. With in_this_chat it is a reminder: the prompt comes back ' +
      'to you in this conversation. Give one kind of time: in_minutes, at, time (with days, or daily without) or every_hours. Times are on the user’s clock. ' +
      'list returns the current time and this project’s tasks with their ids.',
    promptSnippet: 'Schedule a prompt for later or at set times, or a reminder in this chat',
    promptGuidelines: [
      'After schedule_task, answer in one short sentence: the user sees a card with the task and its next run. Never show task ids, and say at most once in a chat that tasks need Texture open.',
      'Use schedule_task only when the user asks for something to happen later or repeatedly; for "remind me", set in_this_chat.',
      'Before schedule_task with a date or weekday you worked out yourself, call it with action list to learn the current time.',
    ],
    parameters: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['create', 'list', 'update', 'delete'] },
        id: { type: 'string', description: 'The task to update or delete, from list or create.' },
        name: { type: 'string', description: 'A short name, such as "Morning issue check".' },
        prompt: { type: 'string', description: 'What to do then, as an instruction to you.' },
        in_this_chat: { type: 'boolean', description: 'create only: a reminder in this conversation instead of a new chat for each run.' },
        in_minutes: { type: 'number', description: 'Once, this many minutes from now.' },
        at: { type: 'string', description: 'Once, at this local date and time: YYYY-MM-DDTHH:MM.' },
        time: { type: 'string', description: 'Repeats at this local time, HH:MM (24-hour): every day, or on days.' },
        days: { type: 'array', items: { type: 'string', enum: days }, description: 'With time: only on these weekdays.' },
        every_hours: { type: 'integer', description: 'Repeats every this many hours, 1 to 720.' },
        enabled: { type: 'boolean', description: 'update only: switch the task on or off.' },
      },
    },
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const answer = await ctx.ui.input(question, JSON.stringify(params ?? {}));
      if (typeof answer !== 'string') throw Error('Texture did not answer.');
      const { error, text, details } = JSON.parse(answer);
      if (error) throw Error(error);
      return { content: [{ type: 'text', text }], details };
    },
  });
}
