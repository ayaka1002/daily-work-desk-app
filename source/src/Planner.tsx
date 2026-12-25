"use client";

import {
  type CSSProperties,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { PlannerJournal } from "./planner-journal";
import { mergePlannerDay } from "./planner-merge";
import { PlannerCloud, plannerFetch } from "./cloud";
import { privateLabels } from "./private-labels";
import { addFeedTasks, retireFeedTasks, type FeedTask } from "./feed-merge";
import { addRecurringTasks } from "./recurring";
import { stableJson } from "./stable-json";

type LaneId = "mine" | "client" | "team" | "support";
type TaskSource = "planned" | "check" | "inbox";

type WorkTask = {
  id: string;
  originId?: string;
  lane: LaneId;
  title: string;
  owner: string;
  durationMinutes: number;
  done: boolean;
  source: TaskSource;
};

type AutoReminderTask = {
  id: string;
  date: string;
  lane: LaneId;
  title: string;
  owner: string;
  durationMinutes?: number;
  source?: TaskSource;
  done?: boolean;
};

type DayPlan = {
  tasks: WorkTask[];
  batchGuard: boolean;
  availableMinutes: number;
  dayNote: string;
  // Deleting an imported reminder is a deliberate decision, not a temporary
  // absence. Keep that decision in the shared plan so another device cannot
  // recreate the same task on its next refresh.
  retiredAutoTaskIds: string[];
};

type FocusLane = "mine" | "client";
type CheckLane = "team" | "support";
type SyncState = "syncing" | "synced" | "local" | "error";
type ReelKind = "mine" | "pr" | "client";

type CloudBackup = {
  id: string;
  createdAt: string;
};

type ScheduleSegment = {
  id: string;
  lane: LaneId;
  title: string;
  start: string;
  end: string;
  minutes: number;
  taskIds: string[];
};

type ScheduleItem = {
  id: string;
  lane: LaneId;
  title: string;
  minutes: number;
  taskIds: string[];
};

const STORAGE_KEY = "daily-work-planner-v1";
const STORAGE_BACKUP_KEY = `${STORAGE_KEY}-backup`;
const STORAGE_PREVIOUS_KEY = `${STORAGE_KEY}-previous`;
const STORAGE_UPDATED_AT_KEY = `${STORAGE_KEY}-updated-at`;
const AUTO_IGNORED_KEY = `${STORAGE_KEY}-auto-ignored`;
const CHECK_MINUTES = 10;
const laneIds = ["mine", "client", "team", "support"] as const;
const focusLaneIds = ["mine", "client"] as const;
const checkLaneIds = ["team", "support"] as const;

const workWindows = [
  { label: "朝", start: "06:00", end: "07:00" },
  { label: "午前", start: "09:00", end: "12:00" },
  { label: "午後", start: "13:00", end: "17:00" },
];
const eveningWindow = { start: "13:00", end: "17:00" };

const capacityMinutes = workWindows.reduce(
  (total, window) => total + timeToMinutes(window.end) - timeToMinutes(window.start),
  0,
);

const lanes: Record<
  LaneId,
  { label: string; short: string; swatch: string; soft: string }
> = {
  mine: {
    label: "マイタスク",
    short: "自分",
    swatch: "#157f78",
    soft: "#dcefeb",
  },
  client: {
    get label() { return `${privateLabels.client}タスク`; },
    short: "顧客",
    swatch: "#4267b2",
    soft: "#e3e9f8",
  },
  team: {
    label: "チーム CHECK",
    short: "確認",
    swatch: "#8a6f2a",
    soft: "#efe6c8",
  },
  support: {
    label: "サポート CHECK",
    short: "支援",
    swatch: "#b45f3c",
    soft: "#f3e2d7",
  },
};

const defaultFocusMinutes: Record<FocusLane, string> = {
  mine: "60",
  client: "60",
};

const tokyoDateFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function formatDateKey(year: number, month: number, day: number) {
  return `${year.toString().padStart(4, "0")}-${month.toString().padStart(2, "0")}-${day
    .toString()
    .padStart(2, "0")}`;
}

function formatTokyoDateKey(date: Date) {
  const parts = tokyoDateFormatter.formatToParts(date);
  const year = Number(parts.find((part) => part.type === "year")?.value);
  const month = Number(parts.find((part) => part.type === "month")?.value);
  const day = Number(parts.find((part) => part.type === "day")?.value);
  return formatDateKey(year, month, day);
}

function todayString() {
  return formatTokyoDateKey(new Date());
}

function shiftDateKey(dateKey: string, amount: number) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) return dateKey;
  const [, year, month, day] = match;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  date.setUTCDate(date.getUTCDate() + amount);
  return formatDateKey(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
}

function dateKeyToUtcTime(dateKey: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) return Number.NaN;
  const [, year, month, day] = match;
  return Date.UTC(Number(year), Number(month) - 1, Number(day));
}

function makeId(prefix: string) {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function timeToMinutes(value: string) {
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
}

function minutesToTime(value: number) {
  const hours = Math.floor(value / 60)
    .toString()
    .padStart(2, "0");
  const minutes = (value % 60).toString().padStart(2, "0");
  return `${hours}:${minutes}`;
}

function roundUpToStep(value: number, step = 5) {
  return Math.ceil(value / step) * step;
}

function currentMinutes(date: Date) {
  return date.getHours() * 60 + date.getMinutes();
}

function resolveLane(value: unknown, title = "", owner = ""): LaneId {
  if (laneIds.includes(value as LaneId)) return value as LaneId;
  if (value === "core") {
    return (`${title} ${owner}`.includes(privateLabels.client) || /client/i.test(`${title} ${owner}`)) ? "client" : "mine";
  }
  return "team";
}

function defaultDurationFor(lane: LaneId, source?: unknown) {
  if (lane === "team" || lane === "support" || source === "inbox") {
    return CHECK_MINUTES;
  }
  return lane === "mine" ? 60 : 60;
}

function createDefaultPlan(date: string): DayPlan {
  void date;
  return {
    batchGuard: true,
    availableMinutes: capacityMinutes,
    dayNote: "",
    retiredAutoTaskIds: [],
    tasks: [],
  };
}

function normalizePlan(date: string, raw: unknown): DayPlan {
  const fallback = createDefaultPlan(date);
  if (!raw || typeof raw !== "object") return fallback;

  const record = raw as {
    batchGuard?: boolean;
    availableMinutes?: number;
    dayNote?: unknown;
    retiredAutoTaskIds?: unknown;
    tasks?: Array<
      Partial<WorkTask> & {
        lane?: LaneId | "core";
        detail?: string;
        priority?: string;
        timing?: string;
      }
    >;
  };

  const tasks = Array.isArray(record.tasks)
    ? record.tasks.map((task, index): WorkTask => {
        const fallbackTask = fallback.tasks[index % fallback.tasks.length];
        const title = task.title ?? fallbackTask?.title ?? "今日のタスク";
        const owner = task.owner ?? (task.lane === "client" ? privateLabels.client : "未設定");
        const lane = resolveLane(task.lane, title, owner);
        const duration =
          typeof task.durationMinutes === "number"
            ? task.durationMinutes
            : defaultDurationFor(lane, task.source);

        return {
          id: task.id ?? makeId("task"),
          originId: typeof task.originId === "string" ? task.originId : undefined,
          lane,
          title,
          owner,
          durationMinutes: Math.max(5, Math.round(duration)),
          done: Boolean(task.done),
          source:
            task.source === "inbox" || lane === "team" || lane === "support"
              ? "check"
              : "planned",
        };
      })
    : fallback.tasks;

  return {
    batchGuard: record.batchGuard ?? true,
    availableMinutes:
      typeof record.availableMinutes === "number"
        ? Math.max(0, Math.round(record.availableMinutes))
        : capacityMinutes,
    dayNote: typeof record.dayNote === "string" ? record.dayNote : "",
    retiredAutoTaskIds: Array.isArray(record.retiredAutoTaskIds)
      ? record.retiredAutoTaskIds.filter((id): id is string => typeof id === "string")
      : [],
    tasks,
  };
}

function normalizeDays(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Plan data must be an object.");
  }

  return Object.fromEntries(
    Object.entries(raw).map(([date, value]) => [date, normalizePlan(date, value)]),
  );
}

function hasStoredWork(days: Record<string, DayPlan>) {
  return Object.values(days).some((day) => day.tasks.length > 0);
}

function taskContentKey(task: WorkTask) {
  return [
    task.lane,
    task.title,
    task.owner,
    task.durationMinutes,
    task.source,
  ].join("\u001f");
}

function formatCheckTaskLabel(task: WorkTask) {
  const owner = task.owner.trim() || "担当者未設定";
  const title = task.title.trim();
  if (owner.includes("｜")) return owner;
  if (
    !title ||
    title === `${owner}のチーム CHECK` ||
    title === `${owner}のサポート CHECK` ||
    title === `${owner}からの確認`
  ) {
    return `${owner}｜確認内容未設定`;
  }
  if (title.includes(owner)) return title;
  return `${owner}｜${title}`;
}

function mergeRecoveredPlan(target: DayPlan | undefined, source: DayPlan | undefined) {
  if (!source || source.tasks.length === 0) {
    return { plan: target, addedCount: 0 };
  }

  const base = target ?? { ...source, tasks: [] };
  const existingKeys = new Set(base.tasks.map(taskContentKey));
  const recoveredTasks = source.tasks
    .filter((task) => !existingKeys.has(taskContentKey(task)))
    .map((task) => ({
      ...task,
      id: makeId("task"),
    }));

  if (recoveredTasks.length === 0) {
    return { plan: base, addedCount: 0 };
  }

  return {
    plan: {
      ...base,
      tasks: [...base.tasks, ...recoveredTasks],
    },
    addedCount: recoveredTasks.length,
  };
}

function summarizeDays(days: Record<string, DayPlan>) {
  const dates = Object.keys(days).sort();
  const taskCount = Object.values(days).reduce((total, day) => total + day.tasks.length, 0);
  return { dates, taskCount };
}

function readIgnoredAutoIds() {
  try {
    return JSON.parse(window.localStorage.getItem(AUTO_IGNORED_KEY) ?? "[]") as string[];
  } catch {
    return [];
  }
}

function readStoredDays(value: string | null) {
  if (!value) return null;
  return normalizeDays(JSON.parse(value));
}

function tryReadStoredDays(value: string | null) {
  try {
    return readStoredDays(value);
  } catch {
    return null;
  }
}

function parseCloudTimestamp(value: unknown) {
  if (typeof value !== "string" || !value) return 0;
  const normalized = value.includes("T") ? value : `${value.replace(" ", "T")}Z`;
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function changedDateKeys(
  previous: Record<string, DayPlan>,
  next: Record<string, DayPlan>,
) {
  const dates = new Set([...Object.keys(previous), ...Object.keys(next)]);
  return [...dates].filter(
    (date) => stableJson(previous[date] ?? null) !== stableJson(next[date] ?? null),
  );
}

async function savePlannerToCloud(
  days: Record<string, DayPlan>,
  changedDates: string[],
  replace = false,
  keepalive = false,
  restore = false,
) {
  // The planner used to send the entire desk for every small edit.  On a
  // phone that can be a large request, and a browser that is being
  // backgrounded can drop it before it reaches DWD.  The API already merges
  // by changed date, so send only the changed plans unless this is an
  // intentional whole-desk restore.
  const payloadDays = replace
    ? days
    : Object.fromEntries(
        changedDates.flatMap((date) =>
          Object.prototype.hasOwnProperty.call(days, date) ? [[date, days[date]]] : [],
        ),
      );
  const response = await plannerFetch("/api/planner", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    // Send only the dates changed on this device.  A full snapshot from an
    // older tab must never overwrite another device's unrelated week.
    body: JSON.stringify({ days: payloadDays, changedDates, replace, restore }),
    keepalive,
  });

  if (!response.ok) {
    throw new Error("Cloud sync failed");
  }

  const payload = (await response.json()) as { days?: unknown };
  if (!payload.days) throw new Error("Cloud sync returned no planner data");
  return normalizeDays(payload.days);
}

function makeScheduleItems(tasks: WorkTask[], done: boolean): ScheduleItem[] {
  const matchingTasks = tasks.filter((task) => task.done === done && task.durationMinutes > 0);
  const focusItems = matchingTasks
    .filter((task) => task.lane === "mine" || task.lane === "client")
    .map((task) => ({
      id: task.id,
      lane: task.lane,
      title: task.title,
      minutes: task.durationMinutes,
      taskIds: [task.id],
    }));
  const teamTasks = matchingTasks.filter((task) => task.lane === "team");
  const supportTasks = matchingTasks.filter((task) => task.lane === "support");
  const supportMinutes = supportTasks.reduce((total, task) => total + task.durationMinutes, 0);
  const checkItems: ScheduleItem[] = [];

  let teamChunkMinutes = 0;
  let teamChunkIds: string[] = [];
  let teamChunkIndex = 0;

  const pushTeamChunk = () => {
    if (teamChunkMinutes <= 0) return;
    checkItems.push({
      id: `team-check-${teamChunkIndex}`,
      lane: "team",
      title: "チーム CHECK",
      minutes: teamChunkMinutes,
      taskIds: teamChunkIds,
    });
    teamChunkIndex += 1;
    teamChunkMinutes = 0;
    teamChunkIds = [];
  };

  for (const task of teamTasks) {
    if (teamChunkMinutes > 0 && teamChunkMinutes + task.durationMinutes > 30) {
      pushTeamChunk();
    }
    teamChunkMinutes += task.durationMinutes;
    teamChunkIds.push(task.id);
    if (teamChunkMinutes >= 30) pushTeamChunk();
  }
  pushTeamChunk();

  if (supportMinutes > 0) {
    checkItems.push({
      id: "support-check",
      lane: "support",
      title: "サポート CHECK",
      minutes: supportMinutes,
      taskIds: supportTasks.map((task) => task.id),
    });
  }

  return [...focusItems, ...checkItems];
}

function appendOverflowItems(
  items: ScheduleItem[],
  itemIndex: number,
  remaining: number,
  overflowItems: ScheduleItem[],
) {
  if (itemIndex >= items.length) return;

  const currentItem = items[itemIndex];
  if (remaining > 0) {
    overflowItems.push({
      ...currentItem,
      id: `${currentItem.id}-overflow`,
      minutes: remaining,
    });
  }

  for (const item of items.slice(itemIndex + 1)) {
    overflowItems.push({
      ...item,
      id: `${item.id}-overflow`,
    });
  }
}

function buildEveningCheckSegments(items: ScheduleItem[]) {
  const totalMinutes = items.reduce((total, item) => total + item.minutes, 0);
  if (totalMinutes <= 0) {
    return { segments: [] as ScheduleSegment[], reservedStart: timeToMinutes(eveningWindow.end) };
  }

  const eveningStart = timeToMinutes(eveningWindow.start);
  const eveningEnd = timeToMinutes(eveningWindow.end);
  let cursor = Math.max(eveningStart, eveningEnd - totalMinutes);
  const segments = items.map((item) => {
    const start = cursor;
    const end = cursor + item.minutes;
    cursor = end;

    return {
      id: `${item.id}-${start}`,
      lane: item.lane,
      title: item.title,
      start: minutesToTime(start),
      end: minutesToTime(end),
      minutes: item.minutes,
      taskIds: item.taskIds,
    };
  });

  return { segments, reservedStart: Math.max(eveningStart, eveningEnd - totalMinutes) };
}

function buildSchedule(
  tasks: WorkTask[],
  selectedDate: string,
  now: Date,
  availableMinutes: number,
) {
  const scheduleItems = makeScheduleItems(tasks, false);
  const completedItems = makeScheduleItems(tasks, true);
  const focusItems = scheduleItems.filter((item) => item.lane === "mine" || item.lane === "client");
  const checkItems = scheduleItems.filter((item) => item.lane === "team" || item.lane === "support");
  const checkSchedule = buildEveningCheckSegments(checkItems);
  const segments: ScheduleSegment[] = [];
  const overflowItems: ScheduleItem[] = [];
  let taskIndex = 0;
  const checkMinutes = checkItems.reduce((total, task) => total + task.minutes, 0);
  let availableRemaining = Math.max(0, availableMinutes - checkMinutes);
  const isToday = selectedDate === todayString();
  const startAfter = isToday ? roundUpToStep(currentMinutes(now)) : 0;
  const usableWindowMinutes = workWindows.reduce((total, window) => {
    const windowStart = Math.max(timeToMinutes(window.start), startAfter);
    const rawWindowEnd = timeToMinutes(window.end);
    const windowEnd =
      window.start === eveningWindow.start
        ? Math.min(rawWindowEnd, checkSchedule.reservedStart)
        : rawWindowEnd;
    return total + Math.max(0, windowEnd - windowStart);
  }, 0);
  const scheduleCapacity = Math.min(availableRemaining, usableWindowMinutes);

  for (const window of workWindows) {
    let cursor = Math.max(timeToMinutes(window.start), startAfter);
    const rawWindowEnd = timeToMinutes(window.end);
    const windowEnd =
      window.start === eveningWindow.start
        ? Math.min(rawWindowEnd, checkSchedule.reservedStart)
        : rawWindowEnd;

    while (
      cursor < windowEnd &&
      taskIndex < focusItems.length &&
      availableRemaining > 0
    ) {
      const task = focusItems[taskIndex];
      const windowRemaining = windowEnd - cursor;

      if (task.minutes > availableRemaining) {
        availableRemaining = 0;
        break;
      }

      if (task.minutes > windowRemaining) {
        break;
      }

      const minutes = task.minutes;
      const start = cursor;
      const end = cursor + minutes;

      segments.push({
        id: `${task.id}-${start}`,
        lane: task.lane,
        title: task.title,
        start: minutesToTime(start),
        end: minutesToTime(end),
        minutes,
        taskIds: task.taskIds,
      });

      cursor = end;
      availableRemaining -= minutes;
      taskIndex += 1;
    }
  }

  appendOverflowItems(focusItems, taskIndex, focusItems[taskIndex]?.minutes ?? 0, overflowItems);
  segments.push(...checkSchedule.segments);

  const scheduledMinutes = segments.reduce((total, segment) => total + segment.minutes, 0);
  const totalMinutes = scheduleItems.reduce((total, task) => total + task.minutes, 0);
  const overflowMinutes = overflowItems.reduce((total, task) => total + task.minutes, 0);

  return {
    segments,
    overflowItems,
    completedItems,
    totalMinutes,
    scheduleCapacity,
    overflowMinutes: Math.max(0, totalMinutes - scheduledMinutes, overflowMinutes),
  };
}

export default function Home() {
  const [selectedDate, setSelectedDate] = useState(todayString);
  // Keep the target date in sync immediately. This prevents a quick date
  // selection followed by task registration from being saved to the previous
  // day before React has completed its state update.
  const selectedDateRef = useRef(selectedDate);
  const [days, setDays] = useState<Record<string, DayPlan>>({});
  const [ignoredAutoIds, setIgnoredAutoIds] = useState<string[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [saveBlocked, setSaveBlocked] = useState(false);
  const [syncReady, setSyncReady] = useState(false);
  const [cloudReady, setCloudReady] = useState(false);
  const [syncState, setSyncState] = useState<SyncState>("syncing");
  const [pendingCount, setPendingCount] = useState(0);
  const [feedWarning, setFeedWarning] = useState("");
  const journalRef = useRef<PlannerJournal | null>(null);
  // A live clock rendered during SSR can differ from the phone's first
  // client render, which causes a hydration error and can make the first
  // input feel unreliable.  Start it only after the desk has mounted.
  const [now, setNow] = useState<Date | null>(null);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [reelPlannerOpen, setReelPlannerOpen] = useState(false);
  const [restoreText, setRestoreText] = useState("");
  const [restoreMessage, setRestoreMessage] = useState("");
  const [reelDraft, setReelDraft] = useState({
    title: "",
    publishDate: shiftDateKey(todayString(), 7),
    kind: "mine" as ReelKind,
    trial: true,
    clientReview: false,
  });
  const [cloudBackups, setCloudBackups] = useState<CloudBackup[]>([]);
  const [backupLoading, setBackupLoading] = useState(false);
  const [focusDrafts, setFocusDrafts] = useState<Record<FocusLane, { title: string; minutes: string }>>({
    mine: { title: "", minutes: defaultFocusMinutes.mine },
    client: { title: "", minutes: defaultFocusMinutes.client },
  });
  const [checkDrafts, setCheckDrafts] = useState<Record<CheckLane, string>>({
    team: "",
    support: "",
  });
  // Mobile keyboards can submit before React has committed the last input
  // state update. Keep an immediate copy so Enter and + always use exactly
  // what is visible in the field.
  const focusDraftsRef = useRef(focusDrafts);
  const checkDraftsRef = useRef(checkDrafts);
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [taskEditDraft, setTaskEditDraft] = useState({
    title: "",
    owner: "",
    minutes: "60",
  });
  const [movingTaskIds, setMovingTaskIds] = useState<string[] | null>(null);
  const [moveTargetDate, setMoveTargetDate] = useState(shiftDateKey(todayString(), 1));
  const lastCloudJsonRef = useRef("");
  const lastCloudDaysRef = useRef<Record<string, DayPlan>>({});
  const replaceNextCloudRef = useRef(false);
  const restoreNextCloudRef = useRef(false);
  const cloudSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const latestCloudSaveRef = useRef(0);
  const latestDaysRef = useRef(days);

  function acceptSaved(snapshot: Record<string, DayPlan>, remote: Record<string, DayPlan>) {
    const local = latestDaysRef.current;
    const result: Record<string, DayPlan> = {};
    for (const date of new Set([...Object.keys(snapshot), ...Object.keys(local), ...Object.keys(remote)])) {
      const before = snapshot[date], current = local[date], saved = remote[date];
      const same = (a: unknown, b: unknown) => stableJson(a ?? null) === stableJson(b ?? null);
      if (same(current, before)) { if (saved) result[date] = saved; continue; }
      if (same(saved, before)) { if (current) result[date] = current; continue; }
      if (!current || !saved) throw new Error("日付の変更が競合しています");
      const empty = { tasks: [] };
      const merged = mergePlannerDay((before ?? empty) as never, current as never, saved as never);
      if (merged.conflicts.length) throw new Error("タスクの変更が競合しています");
      result[date] = merged.day as unknown as DayPlan;
    }
    lastCloudDaysRef.current = remote;
    lastCloudJsonRef.current = JSON.stringify(remote);
    latestDaysRef.current = result;
    journalRef.current?.adopted();
    setDays(result);
  }

  function queuePlannerSave(
    snapshot: Record<string, DayPlan>,
    changedDates: string[],
    replace = false,
    keepalive = false,
    restore = false,
  ) {
    const saveId = ++latestCloudSaveRef.current;
    const journal = journalRef.current;
    if (!journal) return Promise.reject(new Error("保存の準備ができていません"));
    try {
      const dates = replace
        ? [...new Set([...Object.keys(lastCloudDaysRef.current), ...Object.keys(snapshot)])]
        : changedDates;
      for (const date of dates)
        if (stableJson(lastCloudDaysRef.current[date] ?? null) !== stableJson(snapshot[date] ?? null))
          journal.enqueue(date, lastCloudDaysRef.current[date] as never, (snapshot[date] ?? null) as never);
    } catch (error) {
      return Promise.reject(error);
    }
    const run = async () => {
      await journal.flush();
      const response = await plannerFetch("/api/planner", { cache: "no-store" });
      if (!response.ok) throw new Error("保存後の確認に失敗しました");
      const payload = await response.json() as { days?: unknown };
      const savedDays = normalizeDays(payload.days);
      return { saveId, savedDays };
    };
    const queued = cloudSaveQueueRef.current.then(run, run);
    cloudSaveQueueRef.current = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }

  useEffect(() => {
    const loadTimer = window.setTimeout(() => {
      let initialDays: Record<string, DayPlan> = {};
      try {
        journalRef.current = new PlannerJournal((count, error) => {
          setPendingCount(count);
          if (error) setSyncState("error");
        });
      } catch {
        setSaveBlocked(true);
        setSyncState("error");
        return;
      }
      // Never rewrite an existing desk while loading it. Earlier one-off
      // repair routines ran at every refresh and could undo a manual date,
      // deletion or edit that happened moments before. Existing work is now
      // read exactly as saved; only an explicit user action may change it.
      const cleanStoredDays = (currentDays: Record<string, DayPlan>) => currentDays;

      try {
        setIgnoredAutoIds(readIgnoredAutoIds());
        const saved = window.localStorage.getItem(STORAGE_KEY);
        const primary = tryReadStoredDays(saved);
        const backup =
          tryReadStoredDays(window.localStorage.getItem(STORAGE_BACKUP_KEY)) ??
          tryReadStoredDays(window.localStorage.getItem(STORAGE_PREVIOUS_KEY));

        if (primary) {
          initialDays = cleanStoredDays(primary);
          setDays(initialDays);
        } else if (saved) {
          window.localStorage.setItem(`${STORAGE_KEY}-corrupt`, saved);
          if (backup) {
            initialDays = cleanStoredDays(backup);
            setDays(initialDays);
          } else {
            setSaveBlocked(true);
            setDays({});
          }
        } else if (backup) {
          initialDays = cleanStoredDays(backup);
          setDays(initialDays);
        }
      } catch {
        setSaveBlocked(true);
        setDays({});
      } finally {
        setLoaded(true);
        lastCloudDaysRef.current = initialDays;
        void (async () => {
          try {
            await journalRef.current?.flush();
            const response = await plannerFetch("/api/planner", { cache: "no-store" });
            if (response.status === 401) {
              setSyncState("local");
              return;
            }
            if (!response.ok) throw new Error("Cloud sync unavailable");

            const payload = (await response.json()) as {
              days?: unknown;
              updatedAt?: unknown;
            };
            let remoteDays = payload.days ? normalizeDays(payload.days) : null;
            const localHasWork = hasStoredWork(initialDays);

            if (remoteDays) {
              // Keep a task entered while the initial cloud read is still in
              // flight. This is especially common on a phone: the user can
              // select tomorrow and press Enter before the shared desk has
              // finished loading. Previously the later GET replaced that
              // just-entered date with the older server snapshot.
              const pendingLocalDays = latestDaysRef.current;
              const pendingLocalDates = changedDateKeys(initialDays, pendingLocalDays);

              if (pendingLocalDates.length > 0) {
                for (const date of pendingLocalDates) {
                  if (Object.prototype.hasOwnProperty.call(pendingLocalDays, date)) {
                    journalRef.current?.enqueue(date, initialDays[date] as never, pendingLocalDays[date] as never);
                  }
                }
                await journalRef.current?.flush();
                const latest = await plannerFetch("/api/planner", { cache: "no-store" });
                if (!latest.ok) throw new Error("Cloud sync unavailable");
                initialDays = normalizeDays((await latest.json()).days);
              } else {
                initialDays = remoteDays;
              }

              lastCloudDaysRef.current = initialDays;
              lastCloudJsonRef.current = JSON.stringify(initialDays);
              latestDaysRef.current = initialDays;
              setDays(initialDays);
            } else if (localHasWork) {
              // A missing cloud snapshot is not permission to overwrite the
              // workspace from an arbitrary device's cached copy.
              throw new Error("クラウドの保存データが見つかりません");
            }

            setCloudReady(true);
            setSyncState("synced");
          } catch {
            setSyncState("error");
          } finally {
            setSyncReady(true);
          }
        })();
      }
    }, 0);

    return () => window.clearTimeout(loadTimer);
  }, []);

  useEffect(() => {
    if (!loaded) return;
    window.localStorage.setItem(AUTO_IGNORED_KEY, JSON.stringify(ignoredAutoIds));
  }, [ignoredAutoIds, loaded]);

  // Do not import stale automatic work, or write anything until the latest
  // server data and any device-local pending edits have both been read.
  useEffect(() => {
    if (!loaded || !syncReady || !cloudReady || saveBlocked || (import.meta.env.VITE_DWD_QA === 'true' && import.meta.env.VITE_DWD_QA_FEED !== 'true')) return;
    let cancelled = false, busy = false;
    const refreshAutomatic = async () => {
      if (busy || document.visibilityState === 'hidden') return;
      busy = true;
      const before = JSON.stringify(latestDaysRef.current);
      try {
        await journalRef.current?.flush();
        const cloud = new PlannerCloud();
        const remote = normalizeDays(await cloud.readAll());
        const feed = await cloud.readReminderFeed();
        const today = todayString();
        if (cancelled || JSON.stringify(latestDaysRef.current) !== before || journalRef.current?.count()) return;
        if (feed.generatedFor !== today || feed.mode !== 'daily') {
          setFeedWarning('自動予定の最新情報を確認できません');
          return;
        }
        const retired = feed.retiredReminderIds.filter((id: unknown): id is string => typeof id === 'string');
        const retiredSet = new Set(retired);
        const tasks = (feed.tasks as FeedTask[]).filter(item => item && item.date >= today && !retiredSet.has(item.id));
        let next = retireFeedTasks(remote, retired, today);
        next = addFeedTasks(next, tasks, createDefaultPlan);
        next = addRecurringTasks(next, privateLabels.recurringRules, today, createDefaultPlan);
        const dates = changedDateKeys(remote, next);
        lastCloudDaysRef.current = remote;
        lastCloudJsonRef.current = JSON.stringify(remote);
        latestDaysRef.current = next;
        journalRef.current?.adopted();
        setDays(next);
        setFeedWarning('');
        if (dates.length) {
          setSyncState('syncing');
          const { saveId, savedDays } = await queuePlannerSave(next, dates);
          if (!cancelled && saveId === latestCloudSaveRef.current) {
            acceptSaved(next, savedDays);
            setSyncState(journalRef.current?.count() ? 'syncing' : 'synced');
          }
        }
      } catch {
        if (!cancelled) {
          setFeedWarning('自動予定の最新情報を確認できません');
          if (journalRef.current?.count()) setSyncState('error');
        }
      } finally { busy = false; }
    };
    const visible = () => { if (document.visibilityState === 'visible') void refreshAutomatic(); };
    void refreshAutomatic();
    window.addEventListener('focus', visible);
    window.addEventListener('online', visible);
    document.addEventListener('visibilitychange', visible);
    return () => { cancelled = true; window.removeEventListener('focus', visible); window.removeEventListener('online', visible); document.removeEventListener('visibilitychange', visible); };
  }, [loaded, syncReady, cloudReady, saveBlocked]);

  useEffect(() => {
    setNow(new Date());
    const clockTimer = window.setInterval(() => setNow(new Date()), 30000);
    return () => window.clearInterval(clockTimer);
  }, []);

  useEffect(() => {
    latestDaysRef.current = days;
  }, [days]);

  useEffect(() => {
    if (!loaded || !syncReady || saveBlocked) return;
    let busy = false;
    const refresh = async () => {
      if (busy || document.visibilityState === "hidden") return;
      busy = true;
      const before = JSON.stringify(latestDaysRef.current);
      try {
        setSyncState("syncing");
        await journalRef.current?.flush();
        const response = await plannerFetch("/api/planner", { cache: "no-store" });
        if (!response.ok) throw new Error("最新データを取得できません");
        const remote = normalizeDays((await response.json()).days);
        if (JSON.stringify(latestDaysRef.current) !== before || journalRef.current?.count()) return;
        lastCloudDaysRef.current = remote;
        lastCloudJsonRef.current = JSON.stringify(remote);
        latestDaysRef.current = remote;
        journalRef.current?.adopted();
        setDays(remote);
        setCloudReady(true);
        setSyncState("synced");
      } catch { setSyncState("error"); }
      finally { busy = false; }
    };
    const visible = () => { if (document.visibilityState === "visible") void refresh(); };
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [loaded, syncReady, saveBlocked]);

  useEffect(() => {
    if (!loaded || !syncReady || saveBlocked) return;
    const serialized = JSON.stringify(days);
    try {
      const previous = window.localStorage.getItem(STORAGE_KEY);
      if (previous && previous !== serialized && previous !== "{}") {
        window.localStorage.setItem(STORAGE_PREVIOUS_KEY, previous);
      }
      window.localStorage.setItem(STORAGE_KEY, serialized);
      window.localStorage.setItem(STORAGE_UPDATED_AT_KEY, String(Date.now()));
      if (hasStoredWork(days)) {
        window.localStorage.setItem(STORAGE_BACKUP_KEY, serialized);
      }
    } catch {
      // Local storage can fail in restricted browser modes; cloud sync still handles durable state.
    }
  }, [days, loaded, saveBlocked, syncReady]);

  useEffect(() => {
    if (!loaded || !syncReady || saveBlocked || !hasStoredWork(days)) return;
    const serialized = JSON.stringify(days);
    const replace = replaceNextCloudRef.current;
    const changedDates = replace
      ? Object.keys(days)
      : changedDateKeys(lastCloudDaysRef.current, days);
    if (!replace && changedDates.length === 0) return;

    setSyncState("syncing");
    const saveTimer = window.setTimeout(() => {
      const restore = restoreNextCloudRef.current;
      void queuePlannerSave(days, changedDates, replace, false, restore)
        .then(({ saveId, savedDays }) => {
          if (saveId !== latestCloudSaveRef.current) return;
          replaceNextCloudRef.current = false;
          restoreNextCloudRef.current = false;
          acceptSaved(days, savedDays);
          setSyncState(journalRef.current?.count() ? "syncing" : "synced");
        })
        .catch(() => {
          setSyncState("error");
        });
    }, 150);

    return () => window.clearTimeout(saveTimer);
  }, [cloudReady, days, loaded, saveBlocked, syncReady]);

  // Mobile browsers often pause a tab as soon as the user switches apps or
  // locks the phone.  Flush the small, per-date request before that happens
  // instead of leaving the last edit in a debounce timer.
  useEffect(() => {
    if (!loaded || !syncReady || saveBlocked) return;

    const flushPendingSave = () => {
      const currentDays = latestDaysRef.current;
      const replace = replaceNextCloudRef.current;
      const changedDates = replace
        ? Object.keys(currentDays)
        : changedDateKeys(lastCloudDaysRef.current, currentDays);
      if (!replace && changedDates.length === 0) { journalRef.current?.flushOnExit(); return; }

      const restore = restoreNextCloudRef.current;
      void queuePlannerSave(currentDays, changedDates, replace, true, restore)
        .then(({ saveId, savedDays }) => {
          if (saveId !== latestCloudSaveRef.current) return;
          replaceNextCloudRef.current = false;
          restoreNextCloudRef.current = false;
          acceptSaved(currentDays, savedDays);
        })
        .catch(() => {
          // The regular in-app save remains available when a device blocks a
          // background request.  Its visible state will report an error.
        });
      journalRef.current?.flushOnExit();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") flushPendingSave();
    };
    window.addEventListener("pagehide", flushPendingSave);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", flushPendingSave);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [cloudReady, loaded, saveBlocked, syncReady]);

  const plan = useMemo(
    () => days[selectedDate] ?? createDefaultPlan(selectedDate),
    [days, selectedDate],
  );

  const activeLaneMinutes = useMemo(() => {
    return laneIds.reduce(
      (acc, lane) => {
        acc[lane] = plan.tasks
          .filter((task) => task.lane === lane && !task.done)
          .reduce((total, task) => total + task.durationMinutes, 0);
        return acc;
      },
      {} as Record<LaneId, number>,
    );
  }, [plan.tasks]);

  const totalLaneMinutes = useMemo(() => {
    return laneIds.reduce(
      (acc, lane) => {
        acc[lane] = plan.tasks
          .filter((task) => task.lane === lane)
          .reduce((total, task) => total + task.durationMinutes, 0);
        return acc;
      },
      {} as Record<LaneId, number>,
    );
  }, [plan.tasks]);

  const schedule = useMemo(
    () => buildSchedule(plan.tasks, selectedDate, now ?? new Date(0), plan.availableMinutes),
    [now, plan.availableMinutes, plan.tasks, selectedDate],
  );
  const plannedMinutes = laneIds.reduce((total, lane) => total + totalLaneMinutes[lane], 0);
  const barBase = Math.max(plan.availableMinutes, plannedMinutes, 1);
  const remainingMinutes = Math.max(0, plan.availableMinutes - plannedMinutes);
  const capacityOverflowMinutes = Math.max(0, plannedMinutes - plan.availableMinutes);
  const checkMinutes = activeLaneMinutes.team + activeLaneMinutes.support;
  const hour = now ? now.getHours() % 12 : 0;
  const minute = now ? now.getMinutes() : 0;
  const hourAngle = hour * 30 + minute * 0.5;
  const minuteAngle = minute * 6;
  const todayKey = todayString();
  const upcomingDates = useMemo(
    () => Array.from({ length: 7 }, (_, index) => shiftDateKey(todayKey, index)),
    [todayKey],
  );

  function persistChangedDatesNow(
    snapshot: Record<string, DayPlan>,
    changedDates: string[],
  ) {
    // Do not leave a mobile edit waiting for the regular debounce. Phones can
    // suspend a tab immediately after Enter, a date move, or app switching.
    // The API merges only these dates, so this cannot roll back other days.
    if (!loaded || !syncReady || saveBlocked) return;

    setSyncState("syncing");
    void queuePlannerSave(snapshot, changedDates, false, true)
      .then(({ saveId, savedDays }) => {
        if (saveId !== latestCloudSaveRef.current) return;
        acceptSaved(snapshot, savedDays);
        setSyncState(journalRef.current?.count() ? "syncing" : "synced");
      })
      .catch(() => {
        setSyncState("error");
      });
  }

  function updatePlan(updater: (current: DayPlan) => DayPlan, saveNow = true) {
    const targetDate = selectedDateRef.current;
    const currentDays = latestDaysRef.current;
    const current = normalizePlan(
      targetDate,
      currentDays[targetDate] ?? createDefaultPlan(targetDate),
    );
    const nextDays = {
      ...currentDays,
      [targetDate]: updater(current),
    };
    latestDaysRef.current = nextDays;
    setDays(nextDays);
    if (saveNow) persistChangedDatesNow(nextDays, [targetDate]);
  }

  function selectDate(date: string) {
    selectedDateRef.current = date;
    setSelectedDate(date);
  }

  function shiftDate(amount: number) {
    const nextDate = shiftDateKey(selectedDateRef.current, amount);
    selectDate(nextDate);
  }

  function addFocusTask(lane: FocusLane) {
    const draft = focusDraftsRef.current[lane];
    const title = draft.title.trim();
    if (!title) return;
    const duration = Math.max(5, Math.round(Number(draft.minutes) || 30));

    updatePlan((current) => ({
      ...current,
      tasks: [
        ...current.tasks,
        {
          id: makeId("task"),
          lane,
          title,
          owner: lane === "client" ? privateLabels.client : "自分",
          durationMinutes: duration,
          done: false,
          source: "planned",
        },
      ],
    }));
    const nextDrafts = {
      ...focusDraftsRef.current,
      [lane]: { title: "", minutes: draft.minutes || defaultFocusMinutes[lane] },
    };
    focusDraftsRef.current = nextDrafts;
    setFocusDrafts(nextDrafts);
  }

  function createReelPlan() {
    const title = reelDraft.title.trim();
    if (!title || reelDraft.publishDate < todayString()) {
      setRestoreMessage(
        !title ? "リール名を入力してください" : "投稿日は今日以降を選んでください",
      );
      return;
    }

    const workLane: FocusLane = reelDraft.kind === "client" ? "client" : "mine";
    const owner =
      reelDraft.kind === "mine"
        ? "自分"
        : reelDraft.kind === "pr"
          ? privateLabels.pr
          : privateLabels.client;
    const steps: Array<{
      offset: number;
      label: string;
      minutes: number;
      lane?: FocusLane;
      enabled?: boolean;
    }> = [
      { offset: -8, label: "企画・台本・フック作成", minutes: 90 },
      { offset: -5, label: "撮影カット整理", minutes: 30 },
      { offset: -4, label: "撮影・アフレコ", minutes: 90 },
      { offset: -4, label: "動画編集", minutes: 120 },
      {
        offset: -3,
        label: `${privateLabels.trial}投稿`,
        minutes: 30,
        enabled: reelDraft.trial,
      },
      {
        offset: -2,
        label: "トライアル結果確認・採用動画決定",
        minutes: 20,
        enabled: reelDraft.trial,
      },
      {
        offset: -3,
        label: "確認用データ提出",
        minutes: 30,
        lane: "client",
        enabled: reelDraft.clientReview,
      },
      {
        offset: -1,
        label: "修正・最終確認",
        minutes: 60,
        lane: "client",
        enabled: reelDraft.clientReview,
      },
      { offset: -1, label: "キャプション・投稿準備", minutes: 45 },
      { offset: 0, label: "リール投稿", minutes: 30 },
      { offset: 3, label: "初動数値確認", minutes: 20 },
    ];
    const today = todayString();
    const plannedStepCount = steps.filter((step) => step.enabled !== false).length;

    const currentDays = latestDaysRef.current;
    const nextDays = { ...currentDays };

    for (const step of steps) {
      if (step.enabled === false) continue;
      const calculatedDate = shiftDateKey(reelDraft.publishDate, step.offset);
      const date = calculatedDate < today ? today : calculatedDate;
      const current = normalizePlan(
        date,
        nextDays[date] ?? createDefaultPlan(date),
      );
      const taskTitle = `${title}｜${step.label}`;
      if (current.tasks.some((task) => task.title === taskTitle)) continue;

      nextDays[date] = {
        ...current,
        tasks: [
          ...current.tasks,
          {
            id: makeId("reel"),
            lane: step.lane ?? workLane,
            title: taskTitle,
            owner,
            durationMinutes: step.minutes,
            done: false,
            source: "planned",
          },
        ],
      };
    }

    const changedDates = changedDateKeys(currentDays, nextDays);
    latestDaysRef.current = nextDays;
    setDays(nextDays);
    persistChangedDatesNow(nextDays, changedDates);

    selectDate(today);
    setReelPlannerOpen(false);
    setReelDraft((current) => ({
      ...current,
      title: "",
      publishDate: shiftDateKey(today, 7),
    }));
    setRestoreMessage(
      `${title}の制作予定を${plannedStepCount}件追加しました（撮影と編集は同じ日です）`,
    );
  }

  function updateAvailableMinutes(value: string) {
    updatePlan((current) => ({
      ...current,
      availableMinutes: Math.max(0, Math.round(Number(value) || 0)),
    }));
  }

  function updateDayNote(value: string) {
    // Typing: let the short save timer batch keystrokes (it is also flushed when
    // the page is hidden) instead of saving once per character.
    updatePlan((current) => ({ ...current, dayNote: value }), false);
  }

  function addCheckTask(lane: CheckLane) {
    const value = checkDraftsRef.current[lane].trim();
    if (!value) return;
    const [ownerPart, ...detailParts] = value.split(/[｜|]/);
    const owner = ownerPart.trim() || "担当者未設定";
    const detail = detailParts.join("｜").trim();
    updatePlan((current) => ({
      ...current,
      tasks: [
        ...current.tasks,
        {
          id: makeId("task"),
          lane,
          title:
            detail ||
            (lane === "team" ? `${owner}のチーム CHECK` : `${owner}のサポート CHECK`),
          owner,
          durationMinutes: CHECK_MINUTES,
          done: false,
          source: "check",
        },
      ],
    }));
    const nextDrafts = { ...checkDraftsRef.current, [lane]: "" };
    checkDraftsRef.current = nextDrafts;
    setCheckDrafts(nextDrafts);
  }

  function updateTask(id: string, updates: Partial<WorkTask>) {
    updatePlan((current) => ({
      ...current,
      tasks: current.tasks.map((task) => (task.id === id ? { ...task, ...updates } : task)),
    }));
  }

  const editingTask = editingTaskId
    ? plan.tasks.find((task) => task.id === editingTaskId) ?? null
    : null;

  function openTaskEditor(id: string) {
    const task = plan.tasks.find((item) => item.id === id);
    if (!task) return;
    setEditingTaskId(id);
    setTaskEditDraft({
      title: task.title,
      owner: task.owner,
      minutes: String(task.durationMinutes),
    });
  }

  function closeTaskEditor() {
    setEditingTaskId(null);
  }

  function saveTaskEditor() {
    if (!editingTask) return;
    const title = taskEditDraft.title.trim();
    if (!title) return;
    const durationMinutes = Math.max(5, Number.parseInt(taskEditDraft.minutes, 10) || 60);
    const owner = taskEditDraft.owner.trim() || editingTask.owner;

    if (editingTask.id.startsWith("auto-")) {
      setIgnoredAutoIds((current) =>
        Array.from(new Set([...current, editingTask.id])),
      );
      updatePlan((current) => ({
        ...current,
        tasks: current.tasks.map((task) =>
          task.id === editingTask.id
            ? {
                ...task,
                id: makeId("task"),
                // Preserve the exact source key after a manual edit so a
                // refresh cannot recreate the original automatic wording.
                originId: task.originId ?? (editingTask.id.startsWith("auto-") ? editingTask.id : undefined),
                title,
                owner,
                durationMinutes,
              }
            : task,
        ),
      }));
    } else {
      updateTask(editingTask.id, { title, owner, durationMinutes });
    }

    closeTaskEditor();
  }

  function areTasksDone(taskIds: string[]) {
    return (
      taskIds.length > 0 &&
      taskIds.every((id) => plan.tasks.find((task) => task.id === id)?.done)
    );
  }

  function updateTaskGroup(taskIds: string[], done: boolean) {
    const taskIdSet = new Set(taskIds);
    updatePlan((current) => ({
      ...current,
      tasks: current.tasks.map((task) =>
        taskIdSet.has(task.id) ? { ...task, done } : task,
      ),
    }));
  }

  function moveTaskGroup(taskIds: string[], targetDate: string) {
    if (!targetDate || targetDate === selectedDate) return;

    const taskIdSet = new Set(taskIds);
    const tasksToMove = plan.tasks.filter((task) => taskIdSet.has(task.id));
    if (tasksToMove.length === 0) return;

    const autoTaskIds = taskIds.filter((id) => id.startsWith("auto-"));
    if (autoTaskIds.length > 0) {
      setIgnoredAutoIds((current) => Array.from(new Set([...current, ...autoTaskIds])));
    }

    const currentDays = latestDaysRef.current;
    const nextDays = (() => {
      const current = normalizePlan(
        selectedDate,
        currentDays[selectedDate] ?? createDefaultPlan(selectedDate),
      );
      const next = normalizePlan(
        targetDate,
        currentDays[targetDate] ?? createDefaultPlan(targetDate),
      );
      const currentTasksToMove = current.tasks.filter((task) => taskIdSet.has(task.id));
      if (currentTasksToMove.length === 0) return currentDays;

      const movedTasks = currentTasksToMove.map((task) => ({
        ...task,
        id: makeId("task"),
        originId: task.originId ?? (task.id.startsWith("auto-") ? task.id : undefined),
        done: false,
      }));

      return {
        ...currentDays,
        [selectedDate]: {
          ...current,
          tasks: current.tasks.filter((task) => !taskIdSet.has(task.id)),
        },
        [targetDate]: {
          ...next,
          tasks: [...next.tasks, ...movedTasks],
        },
      };
    })();
    if (nextDays === currentDays) return;
    latestDaysRef.current = nextDays;
    setDays(nextDays);
    persistChangedDatesNow(nextDays, [selectedDate, targetDate]);

    setRestoreMessage(`${tasksToMove.length}件を${targetDate}へ移動しました`);
  }

  function carryTaskGroup(taskIds: string[]) {
    moveTaskGroup(taskIds, shiftDateKey(selectedDate, 1));
  }

  function openTaskMover(taskIds: string[]) {
    setMovingTaskIds(taskIds);
    setMoveTargetDate(shiftDateKey(selectedDate, 1));
  }

  function confirmTaskMove() {
    if (!movingTaskIds) return;
    moveTaskGroup(movingTaskIds, moveTargetDate);
    setMovingTaskIds(null);
  }

  function carryTask(id: string) {
    carryTaskGroup([id]);
  }

  function deleteTaskGroup(taskIds: string[]) {
    const taskIdSet = new Set(taskIds);
    const autoTaskIds = plan.tasks
      .filter((task) => taskIdSet.has(task.id))
      .map((task) => task.originId ?? task.id)
      .filter((id) => id.startsWith("auto-"));
    if (autoTaskIds.length > 0) {
      setIgnoredAutoIds((current) => Array.from(new Set([...current, ...autoTaskIds])));
    }
    updatePlan((current) => ({
      ...current,
      retiredAutoTaskIds: Array.from(
        new Set([...current.retiredAutoTaskIds, ...autoTaskIds]),
      ),
      tasks: current.tasks.filter((task) => !taskIdSet.has(task.id)),
    }));
  }

  function deleteTask(id: string) {
    const task = plan.tasks.find((item) => item.id === id);
    const autoTaskId = task ? task.originId ?? task.id : id;
    if (autoTaskId.startsWith("auto-")) {
      setIgnoredAutoIds((current) => Array.from(new Set([...current, autoTaskId])));
    }
    updatePlan((current) => ({
      ...current,
      retiredAutoTaskIds: autoTaskId.startsWith("auto-")
        ? Array.from(new Set([...current.retiredAutoTaskIds, autoTaskId]))
        : current.retiredAutoTaskIds,
      tasks: current.tasks.filter((task) => task.id !== id),
    }));
  }

  function restoreFromJson() {
    try {
      const normalized = normalizeDays(JSON.parse(restoreText));
      const serialized = JSON.stringify(normalized);
      const previous = window.localStorage.getItem(STORAGE_KEY);
      if (previous && previous !== "{}") {
        window.localStorage.setItem(STORAGE_PREVIOUS_KEY, previous);
      }
      window.localStorage.setItem(STORAGE_KEY, serialized);
      window.localStorage.setItem(STORAGE_BACKUP_KEY, serialized);
      window.localStorage.setItem(STORAGE_UPDATED_AT_KEY, String(Date.now()));
      const summary = summarizeDays(normalized);
      setSaveBlocked(false);
      replaceNextCloudRef.current = true;
      restoreNextCloudRef.current = true;
      setDays(normalized);
      if (summary.dates.includes(selectedDate) === false && summary.dates[0]) {
        selectDate(summary.dates[summary.dates.length - 1]);
      }
      setRestoreText("");
      setRestoreMessage(`${summary.dates.length}日分 / ${summary.taskCount}件を復元しました`);
      setRestoreOpen(false);
    } catch {
      setRestoreMessage("JSONを読み込めませんでした");
    }
  }

  function exportData() {
    const serialized = JSON.stringify(days, null, 2);
    const blob = new Blob([serialized], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `daily-work-desk-${todayString()}.json`;
    link.click();
    URL.revokeObjectURL(url);
    setRestoreMessage("書き出しました");
  }

  async function openRestorePanel() {
    setRestoreOpen(true);
    setBackupLoading(true);
    try {
      const response = await plannerFetch("/api/planner?backups=1", { cache: "no-store" });
      if (!response.ok) throw new Error("Backup list unavailable");
      const payload = (await response.json()) as { backups?: CloudBackup[] };
      setCloudBackups(Array.isArray(payload.backups) ? payload.backups : []);
    } catch {
      setCloudBackups([]);
    } finally {
      setBackupLoading(false);
    }
  }

  async function restoreCloudBackup(backup: CloudBackup) {
    setBackupLoading(true);
    try {
      const response = await plannerFetch(
        `/api/planner?backup=${encodeURIComponent(backup.id)}`,
        { cache: "no-store" },
      );
      if (!response.ok) throw new Error("Backup unavailable");
      const payload = (await response.json()) as { days?: unknown };
      const normalized = normalizeDays(payload.days);
      replaceNextCloudRef.current = true;
      restoreNextCloudRef.current = true;
      setDays(normalized);
      setRestoreOpen(false);
      setRestoreMessage(
        `${new Date(backup.createdAt).toLocaleString("ja-JP")}の状態へ戻しました`,
      );
    } catch {
      setRestoreMessage("クラウド履歴から復元できませんでした");
    } finally {
      setBackupLoading(false);
    }
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <div>
          <h1 className="brand-title">DAILY WORK DESK</h1>
        </div>
        <div className="utility-controls" aria-label="Data tools">
          <span className={`sync-pill sync-${syncState}`}>
            {syncState === "syncing"
              ? "SYNCING"
              : syncState === "synced"
                ? "SYNCED"
                : syncState === "local"
                  ? "LOCAL"
                  : "ERROR"}
          </span>
          <small>{import.meta.env.VITE_DWD_QA === 'true' ? '移行検証用 v0.2' : 'GitHub版 v2026.12.25-1'} {pendingCount ? `未送信 ${pendingCount}件` : ""}</small>
          {pendingCount > 0 && <button type="button" className="mini-button" onClick={() => {
            setSyncState("syncing");
            void journalRef.current?.flush().then(() => window.location.reload()).catch(() => setSyncState("error"));
          }}>再送</button>}
          <button type="button" className="mini-button" onClick={openRestorePanel}>
            RESTORE
          </button>
          <button
            type="button"
            className="mini-button reel-plan-button"
            onClick={() => setReelPlannerOpen((current) => !current)}
          >
            リール予定
          </button>
          <button type="button" className="mini-button" onClick={exportData}>
            EXPORT
          </button>
        </div>
        <div className="date-controls" aria-label="日付">
          <button type="button" className="icon-button" onClick={() => shiftDate(-1)}>
            ‹
          </button>
          <input
            aria-label="日付を選択"
            type="date"
            value={selectedDate}
            onChange={(event) => {
              selectDate(event.target.value);
            }}
          />
          <button type="button" className="icon-button" onClick={() => shiftDate(1)}>
            ›
          </button>
        </div>
      </header>

      {feedWarning && <p role="status">{feedWarning}</p>}

      {reelPlannerOpen ? (
        <section className="reel-planner" aria-label="リール制作予定を作る">
          <div className="reel-planner-heading">
            <div>
              <p className="eyebrow">Reel Planner</p>
              <strong>投稿日から逆算して予定を作る</strong>
            </div>
            <button
              type="button"
              className="mini-button"
              onClick={() => setReelPlannerOpen(false)}
            >
              閉じる
            </button>
          </div>
          <div className="reel-planner-fields">
            <label>
              リール名
              <input
                value={reelDraft.title}
                onChange={(event) =>
                  setReelDraft((current) => ({ ...current, title: event.target.value }))
                }
                placeholder="例：ポータブルシャワー"
              />
            </label>
            <label>
              投稿日
              <input
                type="date"
                value={reelDraft.publishDate}
                min={todayKey}
                onChange={(event) =>
                  setReelDraft((current) => ({
                    ...current,
                    publishDate: event.target.value,
                  }))
                }
              />
            </label>
            <label>
              種類
              <select
                value={reelDraft.kind}
                onChange={(event) => {
                  const kind = event.target.value as ReelKind;
                  setReelDraft((current) => ({
                    ...current,
                    kind,
                    clientReview: kind !== "mine",
                  }));
                }}
              >
                <option value="mine">自分の投稿</option>
                <option value="pr">{privateLabels.pr}</option>
                <option value="client">{privateLabels.client}</option>
              </select>
            </label>
          </div>
          <div className="reel-planner-options">
            <label>
              <input
                type="checkbox"
                checked={reelDraft.trial}
                onChange={(event) =>
                  setReelDraft((current) => ({ ...current, trial: event.target.checked }))
                }
              />
              {privateLabels.trial}を入れる
            </label>
            <label>
              <input
                type="checkbox"
                checked={reelDraft.clientReview}
                onChange={(event) =>
                  setReelDraft((current) => ({
                    ...current,
                    clientReview: event.target.checked,
                  }))
                }
              />
              提出・確認を入れる
            </label>
            <button type="button" className="icon-button dark reel-create" onClick={createReelPlan}>
              予定を作る
            </button>
          </div>
          <p className="reel-planner-note">
            台本、撮影、編集、投稿、数値確認まで追加します。撮影と編集は同じ日にまとめます。
          </p>
        </section>
      ) : null}

      {restoreOpen ? (
        <section className="restore-panel" aria-label="Restore JSON">
          <div className="cloud-backups">
            <strong>自動保存の履歴</strong>
            {backupLoading ? <span>読み込み中…</span> : null}
            {!backupLoading && cloudBackups.length === 0 ? (
              <span>履歴はこれから自動で残ります。</span>
            ) : null}
            {cloudBackups.slice(0, 20).map((backup) => (
              <button
                key={backup.id}
                type="button"
                className="backup-button"
                disabled={backupLoading}
                onClick={() => restoreCloudBackup(backup)}
              >
                {new Date(backup.createdAt).toLocaleString("ja-JP")}
              </button>
            ))}
          </div>
          <div className="json-restore">
            <textarea
              aria-label="復元JSON"
              value={restoreText}
              onChange={(event) => setRestoreText(event.target.value)}
              placeholder="書き出したJSONから戻す場合はここへ貼り付け"
            />
            <div className="restore-actions">
              <button type="button" className="mini-button dark" onClick={restoreFromJson}>
                APPLY
              </button>
              <button type="button" className="mini-button" onClick={() => setRestoreOpen(false)}>
                CLOSE
              </button>
            </div>
          </div>
        </section>
      ) : null}

      {movingTaskIds ? (
        <section className="move-panel" aria-label="タスクを移動">
          <strong>タスクを移動</strong>
          <label>
            移動先
            <input
              aria-label="移動先の日付"
              type="date"
              value={moveTargetDate}
              onChange={(event) => setMoveTargetDate(event.target.value)}
            />
          </label>
          <div className="move-shortcuts">
            <button type="button" className="mini-button" onClick={() => setMoveTargetDate(shiftDateKey(selectedDate, -1))}>
              前日
            </button>
            <button type="button" className="mini-button" onClick={() => setMoveTargetDate(shiftDateKey(selectedDate, 1))}>
              翌日
            </button>
            <button type="button" className="mini-button" onClick={() => setMoveTargetDate(shiftDateKey(selectedDate, 3))}>
              3日後
            </button>
          </div>
          <div className="move-actions">
            <button type="button" className="mini-button dark" onClick={confirmTaskMove}>
              移動する
            </button>
            <button type="button" className="mini-button" onClick={() => setMovingTaskIds(null)}>
              キャンセル
            </button>
          </div>
        </section>
      ) : null}

      {restoreMessage ? <p className="restore-message">{restoreMessage}</p> : null}

      <section className="overview-grid" aria-label="今日の配分">
        <div className={`capacity-card ${capacityOverflowMinutes > 0 ? "is-over" : ""}`}>
          <div className="capacity-header">
            <div>
              <p className="eyebrow">Auto Plan</p>
              <h2>{plannedMinutes} / {plan.availableMinutes}分</h2>
            </div>
            <div className="capacity-actions">
              <label className="day-note-input">
                予定
                <input
                  aria-label="予定"
                  value={plan.dayNote}
                  onChange={(event) => updateDayNote(event.target.value)}
                />
              </label>
              <label className="capacity-input">
                作業枠
                <input
                  aria-label="今日の作業可能分数"
                  inputMode="numeric"
                  value={plan.availableMinutes}
                  onChange={(event) => updateAvailableMinutes(event.target.value)}
                />
              </label>
              <span className="capacity-pill">
                {capacityOverflowMinutes > 0
                  ? `+${capacityOverflowMinutes}分`
                  : `空き${remainingMinutes}分`}
              </span>
            </div>
          </div>
          <div className="allocation-bars" aria-hidden="true">
            {laneIds.map((lane) => (
              <span
                key={lane}
                className={`allocation-fill lane-${lane}`}
                style={{ width: `${(totalLaneMinutes[lane] / barBase) * 100}%` }}
              />
            ))}
          </div>
          <div className="capacity-legend">
            {laneIds.map((lane) => (
              <span key={lane}>
                <i style={{ backgroundColor: lanes[lane].swatch }} />
                {lanes[lane].label}
                <b>{totalLaneMinutes[lane]}分</b>
              </span>
            ))}
          </div>
        </div>

        <div className="clock-card">
          <div
            className="analog-clock"
            style={
              {
                "--hour-angle": `${hourAngle}deg`,
                "--minute-angle": `${minuteAngle}deg`,
              } as CSSProperties
            }
            aria-hidden="true"
          >
            <span className="clock-hand hour-hand" />
            <span className="clock-hand minute-hand" />
            <span className="clock-dot" />
          </div>
          <div>
            <p className="eyebrow">Now</p>
            <strong>
              {now
                ? now.toLocaleTimeString("ja-JP", {
                    hour: "2-digit",
                    minute: "2-digit",
                  })
                : "--:--"}
            </strong>
          </div>
        </div>
      </section>

      <section className="week-strip" aria-label="今日から7日間">
        <div className="week-strip-heading">
          <span>今日から7日間</span>
        </div>
        <div className="week-days">
          {upcomingDates.map((date) => {
            const activeCount =
              days[date]?.tasks.filter((task) => !task.done).length ?? 0;
            const label = new Intl.DateTimeFormat("ja-JP", {
              month: "numeric",
              day: "numeric",
              weekday: "short",
              timeZone: "UTC",
            }).format(new Date(`${date}T00:00:00Z`));
            return (
              <button
                key={date}
                type="button"
                className={selectedDate === date ? "is-selected" : ""}
                onClick={() => selectDate(date)}
              >
                <span>{label}</span>
                <b>{activeCount}件</b>
              </button>
            );
          })}
        </div>
      </section>

      <section className="main-board">
        <div className="left-workspace">
          <section className="workspace-panel schedule-panel">
            <div className="section-heading">
              <div>
                <p className="eyebrow">Schedule</p>
              </div>
              <div className="window-chips">
                {workWindows.map((window) => (
                  <span key={window.label}>
                    {window.start}-{window.end}
                  </span>
                ))}
              </div>
            </div>

            <div className="schedule-list">
              {schedule.segments.length === 0 &&
              schedule.overflowItems.length === 0 &&
              schedule.completedItems.length === 0 ? (
                <p className="empty-state">今日のタスクを入れると自動で並びます。</p>
              ) : (
                <>
                  {schedule.segments.map((segment) => (
                    <article key={segment.id} className={`schedule-row lane-${segment.lane}`}>
                      <time>
                        {segment.start}-{segment.end}
                      </time>
                      <div className="schedule-check">
                        <input
                          type="checkbox"
                          aria-label={`${segment.title}を完了にする`}
                          checked={areTasksDone(segment.taskIds)}
                          onChange={(event) =>
                            updateTaskGroup(segment.taskIds, event.target.checked)
                          }
                        />
                        <span>{segment.title}</span>
                      </div>
                      <b>{segment.minutes}分</b>
                      <div className="row-actions">
                        {segment.taskIds.length === 1 &&
                        (segment.lane === "mine" || segment.lane === "client") ? (
                          <button
                            type="button"
                            className="row-action row-edit"
                            aria-label={`${segment.title}を編集`}
                            onClick={() => openTaskEditor(segment.taskIds[0])}
                          >
                            ✎
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="row-action row-carry"
                          aria-label={`${segment.title}を翌日に持ち越す`}
                          onClick={() => carryTaskGroup(segment.taskIds)}
                        >
                          ›
                        </button>
                        <button
                          type="button"
                          className="row-action row-move"
                          aria-label={`${segment.title}を別の日へ移動`}
                          onClick={() => openTaskMover(segment.taskIds)}
                        >
                          ↔
                        </button>
                        <button
                          type="button"
                          className="row-action row-delete"
                          aria-label={`${segment.title}を削除`}
                          onClick={() => deleteTaskGroup(segment.taskIds)}
                        >
                          ×
                        </button>
                      </div>
                    </article>
                  ))}
                  {schedule.overflowItems.map((item) => (
                    <article key={item.id} className={`schedule-row overflow-row lane-${item.lane}`}>
                      <time>未配置</time>
                      <div className="schedule-check">
                        <input
                          type="checkbox"
                          aria-label={`${item.title}を完了にする`}
                          checked={areTasksDone(item.taskIds)}
                          onChange={(event) =>
                            updateTaskGroup(item.taskIds, event.target.checked)
                          }
                        />
                        <span>{item.title}</span>
                      </div>
                      <b>{item.minutes}分</b>
                      <div className="row-actions">
                        {item.taskIds.length === 1 &&
                        (item.lane === "mine" || item.lane === "client") ? (
                          <button
                            type="button"
                            className="row-action row-edit"
                            aria-label={`${item.title}を編集`}
                            onClick={() => openTaskEditor(item.taskIds[0])}
                          >
                            ✎
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="row-action row-carry"
                          aria-label={`${item.title}を翌日に持ち越す`}
                          onClick={() => carryTaskGroup(item.taskIds)}
                        >
                          ›
                        </button>
                        <button
                          type="button"
                          className="row-action row-move"
                          aria-label={`${item.title}を別の日へ移動`}
                          onClick={() => openTaskMover(item.taskIds)}
                        >
                          ↔
                        </button>
                        <button
                          type="button"
                          className="row-action row-delete"
                          aria-label={`${item.title}を削除`}
                          onClick={() => deleteTaskGroup(item.taskIds)}
                        >
                          ×
                        </button>
                      </div>
                    </article>
                  ))}
                  {schedule.completedItems.length > 0 ? (
                    <details className="completed-block">
                      <summary>完了済み {schedule.completedItems.length}件</summary>
                      {schedule.completedItems.map((item) => (
                        <article
                          key={`${item.id}-done`}
                          className={`schedule-row completed-row lane-${item.lane} is-done`}
                        >
                          <time>完了</time>
                          <div className="schedule-check">
                            <input
                              type="checkbox"
                              aria-label={`${item.title}を未完了に戻す`}
                              checked={areTasksDone(item.taskIds)}
                              onChange={(event) =>
                                updateTaskGroup(item.taskIds, event.target.checked)
                              }
                            />
                            <span>{item.title}</span>
                          </div>
                          <b>{item.minutes}分</b>
                          <div className="row-actions">
                            {item.taskIds.length === 1 &&
                            (item.lane === "mine" || item.lane === "client") ? (
                              <button
                                type="button"
                                className="row-action row-edit"
                                aria-label={`${item.title}を編集`}
                                onClick={() => openTaskEditor(item.taskIds[0])}
                              >
                                ✎
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="row-action row-carry"
                              aria-label={`${item.title}を翌日に持ち越す`}
                              onClick={() => carryTaskGroup(item.taskIds)}
                            >
                              ›
                            </button>
                            <button
                              type="button"
                              className="row-action row-move"
                              aria-label={`${item.title}を別の日へ移動`}
                              onClick={() => openTaskMover(item.taskIds)}
                            >
                              ↔
                            </button>
                            <button
                              type="button"
                              className="row-action row-delete"
                              aria-label={`${item.title}を削除`}
                              onClick={() => deleteTaskGroup(item.taskIds)}
                            >
                              ×
                            </button>
                          </div>
                        </article>
                      ))}
                    </details>
                  ) : null}
                </>
              )}
            </div>
          </section>

          <section className="workspace-panel focus-panel">
            <div className="section-heading">
              <div>
                <p className="eyebrow">Tasks</p>
              </div>
            </div>

            <div className="focus-grid">
              {focusLaneIds.map((lane) => (
                <div key={lane} className="task-lane">
                  <div className="lane-heading">
                    <span style={{ backgroundColor: lanes[lane].swatch }} />
                    <h3>{lanes[lane].label}</h3>
                    <b>{activeLaneMinutes[lane]}分</b>
                  </div>
                  <form
                    className="focus-form"
                    onSubmit={(event) => {
                      event.preventDefault();
                      addFocusTask(lane);
                    }}
                  >
                    <input
                      aria-label={`${lanes[lane].label}のタスク`}
                      value={focusDrafts[lane].title}
                      onChange={(event) => {
                        const nextDrafts = {
                          ...focusDraftsRef.current,
                          [lane]: { ...focusDraftsRef.current[lane], title: event.target.value },
                        };
                        focusDraftsRef.current = nextDrafts;
                        setFocusDrafts(nextDrafts);
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                        event.preventDefault();
                        addFocusTask(lane);
                      }}
                      placeholder="今日やること"
                    />
                    <input
                      aria-label={`${lanes[lane].label}の分数`}
                      className="minutes-input"
                      inputMode="numeric"
                      value={focusDrafts[lane].minutes}
                      onChange={(event) => {
                        const nextDrafts = {
                          ...focusDraftsRef.current,
                          [lane]: { ...focusDraftsRef.current[lane], minutes: event.target.value },
                        };
                        focusDraftsRef.current = nextDrafts;
                        setFocusDrafts(nextDrafts);
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                        event.preventDefault();
                        addFocusTask(lane);
                      }}
                      placeholder="60"
                    />
                    <button
                      type="button"
                      className="icon-button dark"
                      aria-label={`${lanes[lane].label}を追加`}
                      onClick={() => addFocusTask(lane)}
                    >
                      +
                    </button>
                  </form>
                </div>
              ))}
            </div>
          </section>
        </div>

        <aside className="workspace-panel check-panel">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Checks</p>
            </div>
            <span className="ten-minutes">1件=10分</span>
          </div>

          <div className="check-stack">
            {checkLaneIds.map((lane) => (
              <section key={lane} className={`check-box lane-${lane}`}>
                <div className="lane-heading">
                  <span style={{ backgroundColor: lanes[lane].swatch }} />
                  <h3>{lanes[lane].label}</h3>
                  <b>{activeLaneMinutes[lane]}分</b>
                </div>
                <form
                  className="check-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    addCheckTask(lane);
                  }}
                >
                  <input
                    aria-label={`${lanes[lane].label}の相手`}
                    value={checkDrafts[lane]}
                    onChange={(event) => {
                      const nextDrafts = { ...checkDraftsRef.current, [lane]: event.target.value };
                      checkDraftsRef.current = nextDrafts;
                      setCheckDrafts(nextDrafts);
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                      event.preventDefault();
                      addCheckTask(lane);
                    }}
                    placeholder="名前｜確認内容"
                  />
                  <button
                    type="button"
                    className="icon-button dark"
                    aria-label={`${lanes[lane].label}を追加`}
                    onClick={() => addCheckTask(lane)}
                  >
                    +
                  </button>
                </form>
                <div className="check-list">
                  {plan.tasks
                    .filter((task) => task.lane === lane)
                    .map((task) => {
                      const taskLabel = formatCheckTaskLabel(task);
                      return (
                      <article
                        key={task.id}
                        className={`check-item ${task.done ? "is-done" : ""}`}
                      >
                        <label>
                          <input
                            type="checkbox"
                            checked={task.done}
                            onChange={(event) =>
                              updateTask(task.id, { done: event.target.checked })
                            }
                          />
                          <span title={taskLabel}>{taskLabel}</span>
                        </label>
                        <div className="row-actions">
                          <button
                            type="button"
                            className="row-action row-edit"
                            aria-label={`${taskLabel}を編集`}
                            onClick={() => openTaskEditor(task.id)}
                          >
                            ✎
                          </button>
                          <button
                            type="button"
                            className="row-action row-carry"
                            aria-label={`${taskLabel}を翌日に持ち越す`}
                            onClick={() => carryTask(task.id)}
                          >
                            ›
                          </button>
                          <button
                            type="button"
                            className="row-action row-move"
                            aria-label={`${taskLabel}を別の日へ移動`}
                            onClick={() => openTaskMover([task.id])}
                          >
                            ↔
                          </button>
                          <button
                            type="button"
                            className="row-action row-delete"
                            aria-label={`${taskLabel}を削除`}
                            onClick={() => deleteTask(task.id)}
                          >
                            ×
                          </button>
                        </div>
                      </article>
                      );
                    })}
                </div>
              </section>
            ))}
          </div>

          <div className="check-total">
            <span>チェック作業</span>
            <strong>{checkMinutes}分</strong>
          </div>
        </aside>
      </section>

      {editingTask ? (
        <div className="task-edit-backdrop" role="presentation" onMouseDown={closeTaskEditor}>
          <form
            className="task-edit-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="task-edit-title"
            onMouseDown={(event) => event.stopPropagation()}
            onSubmit={(event) => {
              event.preventDefault();
              saveTaskEditor();
            }}
          >
            <div className="task-edit-heading">
              <div>
                <p className="eyebrow">Edit task</p>
                <h2 id="task-edit-title">タスクを修正</h2>
              </div>
              <button
                type="button"
                className="modal-close"
                aria-label="編集を閉じる"
                onClick={closeTaskEditor}
              >
                ×
              </button>
            </div>
            <label className="task-edit-field">
              タスク名
              <input
                autoFocus
                value={taskEditDraft.title}
                onChange={(event) =>
                  setTaskEditDraft((current) => ({ ...current, title: event.target.value }))
                }
              />
            </label>
            <div className="task-edit-grid">
              <label className="task-edit-field">
                担当
                <input
                  value={taskEditDraft.owner}
                  onChange={(event) =>
                    setTaskEditDraft((current) => ({ ...current, owner: event.target.value }))
                  }
                />
              </label>
              <label className="task-edit-field">
                時間（分）
                <input
                  inputMode="numeric"
                  value={taskEditDraft.minutes}
                  onChange={(event) =>
                    setTaskEditDraft((current) => ({ ...current, minutes: event.target.value }))
                  }
                />
              </label>
            </div>
            <p className="task-edit-note">
              自動予定を修正した場合は、この日だけ手動予定として保存されます。
            </p>
            <div className="task-edit-actions">
              <button type="button" className="secondary-button" onClick={closeTaskEditor}>
                キャンセル
              </button>
              <button type="submit" className="primary-button">保存</button>
            </div>
          </form>
        </div>
      ) : null}
    </main>
  );
}
