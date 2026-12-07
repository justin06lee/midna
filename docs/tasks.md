# The day's task list

Justin asked for "a good task management system every day" (Dec 6): a day's to-dos as a list he ticks, not a timed schedule, and not markdown with literal `[ ]`.

## What it is

- A day's list is tasks in midna's database with `day` set (`2026-12-07`) and a `position` in that day's order (migration 24). A task added to a day's list is due at 23:59 that day, so it's also in midna's "Open tasks".
- Ticking sets the task's status to `done`, and unticking sets it back to `todo`. Deleting from the list sets it to `dropped`; nothing is deleted.
- midna sees the list every turn in its own "Today's list" section: `3/10 done`, then each task with `[x]` or `[ ]` and its id.

## How midna sends one

`day_list` (date, add, include, order) returns the list and a `block`. midna puts the block verbatim in its reply or in `message_user`:

````
```midna:tasklist 2026-12-07
- [ ] Read Justice, chapter 4
- [x] Gym
```
````

The system prompt tells midna to use this for a day's to-dos, never a markdown checklist. A tick in the app shows to midna in its next turn. midna ticks with `task_save` (status `done` or `todo`).

## Components in messages

A fenced block whose info string is `midna:<kind> <arg>` is a component. The apps draw it with the component registered for its kind (`COMPONENTS` in `clients/mobile/src/markdown.tsx` and `clients/desktop/src/markdown.tsx`). Where no component is registered, it's read as code. `tasklist` is the first; decision cards or a money summary would follow the same shape.

- **The block's lines** are the list as it was when sent. The app shows those lines until the live list arrives, and keeps them if the host is too old (404); ticks then stay on the phone.
- **iMessage and push** read it through `plainText`: a `midna:` block becomes its lines, and checklist lines become ☐ and ☑.
- A plain markdown checklist (`- [ ]`, `- [x]`) is drawn with boxes too, ticked on that device only. It's not backed by tasks.

## In the apps

- **iPhone, in chat**: a card on the page's dim tone. It shows the day ("Today", "Tomorrow", or a weekday) and `3/10`, then each task with a round box. Tap the box or the row to tick it. Done items are greyed and struck. The tick has a short pop, the only motion, to confirm it took.
- **iPhone, Today tab**: the list comes first, under the date, with progress at the right. The timed blocks come after, under "Schedule". Tap a box to tick, tap the words to rename, and empty them to delete (it asks). Hold the handle at the right and drag to reorder. Add at the foot with "Add a task".
- **Mac**: the same card in chat, ticked with a click. Today leads with the editable list: click a box to tick, click the words to rename (empty them to delete), drag a row by its handle (shown on hover) to reorder, and add at the foot, with progress beside "Tasks". "Due" leaves out the list's own tasks.
- Every change emits a `tasks` event on the stream, so a list on any screen fetches itself again.

## API

| Route | |
|---|---|
| `GET /v1/tasks/day?date=` | the day's list (today in midna's timezone without a date): `{ date, tasks, done, total }` |
| `POST /v1/tasks/day` | `{ title, date?, notes? }`: a new task at the end |
| `PATCH /v1/tasks/:id` | `{ done?, title?, notes? }` |
| `DELETE /v1/tasks/:id` | takes it off its list (status `dropped`) |
| `PUT /v1/tasks/day/:date/order` | `{ ids }` in the new order |

They're open to desktop, phone, CLI and host tokens, not bridges.
