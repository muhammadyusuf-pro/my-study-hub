"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

type Section = "timer" | "tasks" | "flashcards";

const SECTIONS: { id: Section; label: string }[] = [
  { id: "timer", label: "Timer" },
  { id: "tasks", label: "Tasks" },
  { id: "flashcards", label: "Flashcards" },
];

const HEADINGS: Record<Section, string> = {
  timer: "Pomodoro Timer",
  tasks: "Daily To-Do List",
  flashcards: "Flashcards",
};

const STORAGE_KEYS = {
  timerMode: "study-hub:timer-mode",
  tasks: "study-hub:tasks",
  flashcards: "study-hub:flashcards",
  cyclesToday: "study-hub:cycles-today",
} as const;

// Syncs state with localStorage via useSyncExternalStore so the initial
// (server) render and the first client render match — no hydration flash.
function useLocalStorageState<T>(key: string, initialValue: T) {
  const cacheRef = useRef<{ raw: string | null; value: T }>({
    raw: null,
    value: initialValue,
  });

  const subscribe = useCallback((onStoreChange: () => void) => {
    window.addEventListener("storage", onStoreChange);
    return () => window.removeEventListener("storage", onStoreChange);
  }, []);

  const getSnapshot = useCallback(() => {
    const raw = localStorage.getItem(key);
    if (raw !== cacheRef.current.raw) {
      cacheRef.current = { raw, value: raw === null ? initialValue : (JSON.parse(raw) as T) };
    }
    return cacheRef.current.value;
  }, [key, initialValue]);

  const getServerSnapshot = useCallback(() => initialValue, [initialValue]);

  const value = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  const setValue = useCallback(
    (updater: T | ((prev: T) => T)) => {
      const next = typeof updater === "function" ? (updater as (prev: T) => T)(getSnapshot()) : updater;
      localStorage.setItem(key, JSON.stringify(next));
      window.dispatchEvent(new StorageEvent("storage", { key }));
    },
    [key, getSnapshot]
  );

  return [value, setValue] as const;
}

type TimerMode = "25/5" | "50/10";
type TimerPhase = "work" | "break";

const MODES: { id: TimerMode; label: string; workMinutes: number; breakMinutes: number }[] = [
  { id: "25/5", label: "25 / 5", workMinutes: 25, breakMinutes: 5 },
  { id: "50/10", label: "50 / 10", workMinutes: 50, breakMinutes: 10 },
];

function todayLabel() {
  return new Date().toDateString();
}

const DEFAULT_CYCLES: { date: string; count: number } = { date: "", count: 0 };

function formatTime(totalSeconds: number) {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes.toString().padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;
}

// Synthesizes a soft two-tone "ding-dong" chime (no audio file needed).
function playChime() {
  type WindowWithWebkitAudio = Window & { webkitAudioContext?: typeof AudioContext };
  const AudioContextClass =
    window.AudioContext ?? (window as WindowWithWebkitAudio).webkitAudioContext;
  if (!AudioContextClass) return;

  const ctx = new AudioContextClass();

  const playTone = (frequency: number, startTime: number, duration: number) => {
    const oscillator = ctx.createOscillator();
    const gain = ctx.createGain();
    oscillator.type = "sine";
    oscillator.frequency.value = frequency;
    // Gentle attack/decay envelope so each tone sounds soft, not like a buzzer.
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.exponentialRampToValueAtTime(0.25, startTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);
    oscillator.connect(gain);
    gain.connect(ctx.destination);
    oscillator.start(startTime);
    oscillator.stop(startTime + duration);
  };

  const now = ctx.currentTime;
  playTone(880, now, 0.45); // "ding"
  playTone(659.25, now + 0.35, 0.55); // "dong"

  window.setTimeout(() => ctx.close(), 1000);
}

// Owns the countdown state. Called once from Home (which never unmounts)
// so the timer keeps running while the Timer tab isn't the visible section.
function usePomodoroTimer() {
  const [mode, setMode] = useLocalStorageState<TimerMode>(STORAGE_KEYS.timerMode, "25/5");
  const activeModeConfig = MODES.find((m) => m.id === mode)!;

  const [phase, setPhase] = useState<TimerPhase>("work");

  // Reset to a fresh work session whenever the mode changes (user click, or
  // the saved mode loading in after hydration) instead of a setState-in-effect.
  const [renderedMode, setRenderedMode] = useState(mode);
  const [secondsLeft, setSecondsLeft] = useState(activeModeConfig.workMinutes * 60);
  const [isRunning, setIsRunning] = useState(false);
  const [timeUp, setTimeUp] = useState(false);
  if (mode !== renderedMode) {
    setRenderedMode(mode);
    setPhase("work");
    setSecondsLeft(activeModeConfig.workMinutes * 60);
    setIsRunning(false);
    setTimeUp(false);
  }

  // Cycles completed today, persisted. Derived (not written) against
  // today's date so stale counts from a previous day just read as 0 — no
  // setState-during-render, and no SSR access to localStorage/Date mismatches.
  const [cyclesToday, setCyclesToday] = useLocalStorageState(
    STORAGE_KEYS.cyclesToday,
    DEFAULT_CYCLES
  );
  const cyclesCompletedToday = cyclesToday.date === todayLabel() ? cyclesToday.count : 0;

  // Mirrors secondsLeft/phase into refs so the interval tick below can
  // read/write the latest values without depending on (and restarting on)
  // every second.
  const secondsLeftRef = useRef(secondsLeft);
  useEffect(() => {
    secondsLeftRef.current = secondsLeft;
  }, [secondsLeft]);

  const phaseRef = useRef(phase);
  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  useEffect(() => {
    if (!isRunning) return;
    const interval = setInterval(() => {
      secondsLeftRef.current = Math.max(secondsLeftRef.current - 1, 0);
      setSecondsLeft(secondsLeftRef.current);

      if (secondsLeftRef.current === 0) {
        playChime();
        if (phaseRef.current === "work") {
          // Work session done: count it, then auto-start the break.
          setCyclesToday((prev) => {
            const today = todayLabel();
            const countSoFarToday = prev.date === today ? prev.count : 0;
            return { date: today, count: countSoFarToday + 1 };
          });
          phaseRef.current = "break";
          setPhase("break");
          secondsLeftRef.current = activeModeConfig.breakMinutes * 60;
          setSecondsLeft(secondsLeftRef.current);
        } else {
          // Break done: reset to work time and wait for the user to press Start.
          phaseRef.current = "work";
          setPhase("work");
          secondsLeftRef.current = activeModeConfig.workMinutes * 60;
          setSecondsLeft(secondsLeftRef.current);
          setIsRunning(false);
          setTimeUp(true);
        }
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [isRunning, activeModeConfig, setCyclesToday]);

  const start = () => {
    setTimeUp(false);
    setIsRunning(true);
  };

  const reset = () => {
    setIsRunning(false);
    setTimeUp(false);
    setPhase("work");
    setSecondsLeft(activeModeConfig.workMinutes * 60);
  };

  const startTest = () => {
    setIsRunning(false);
    setTimeUp(false);
    setPhase("work");
    setSecondsLeft(5);
  };

  return {
    mode,
    setMode,
    secondsLeft,
    isRunning,
    setIsRunning,
    timeUp,
    cyclesCompleted: cyclesCompletedToday,
    start,
    reset,
    startTest,
  };
}

const TIMER_FLAMES: { left: string; width: number; height: number; duration: string; delay: string; big?: boolean }[] = [
  { left: "2%", width: 70, height: 190, duration: "2.4s", delay: "0s" },
  { left: "13%", width: 95, height: 260, duration: "2.9s", delay: "0.35s", big: true },
  { left: "27%", width: 78, height: 220, duration: "2.1s", delay: "0.15s" },
  { left: "40%", width: 110, height: 300, duration: "2.7s", delay: "0.55s", big: true },
  { left: "55%", width: 90, height: 250, duration: "2.3s", delay: "0.25s" },
  { left: "69%", width: 100, height: 280, duration: "3s", delay: "0.45s", big: true },
  { left: "82%", width: 80, height: 225, duration: "2.5s", delay: "0.1s" },
  { left: "93%", width: 65, height: 180, duration: "2.6s", delay: "0.3s" },
];

function TimerFlames() {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-0 bottom-0 z-0 h-[clamp(240px,42vh,440px)] overflow-hidden"
    >
      <style>{`
        @keyframes timer-flame-flicker {
          0%   { transform: translateY(0) scaleY(1) scaleX(1); opacity: 0.75; }
          20%  { transform: translateY(-10px) scaleY(1.12) scaleX(0.92); opacity: 0.95; }
          45%  { transform: translateY(-22px) scaleY(0.88) scaleX(1.1); opacity: 0.65; }
          70%  { transform: translateY(-8px) scaleY(1.18) scaleX(0.94); opacity: 0.9; }
          100% { transform: translateY(0) scaleY(1) scaleX(1); opacity: 0.75; }
        }
        @keyframes timer-glow-pulse {
          0%, 100% { opacity: 0.6; transform: scale(1); }
          50% { opacity: 0.85; transform: scale(1.06); }
        }
        .timer-flame-glow {
          position: absolute;
          inset: 0;
          background: radial-gradient(
            ellipse 65% 90% at 50% 100%,
            rgba(249, 115, 22, 0.65) 0%,
            rgba(234, 88, 12, 0.35) 45%,
            rgba(234, 88, 12, 0) 75%
          );
          filter: blur(28px);
          animation: timer-glow-pulse 2.4s ease-in-out infinite;
        }
        .timer-flame {
          position: absolute;
          bottom: -20px;
          border-radius: 50% 50% 45% 45% / 65% 65% 35% 35%;
          background: linear-gradient(
            to top,
            #b91c1c 0%,
            #ea580c 30%,
            #f97316 55%,
            #fbbf24 78%,
            rgba(254, 240, 138, 0) 100%
          );
          transform-origin: bottom center;
          animation-name: timer-flame-flicker;
          animation-timing-function: ease-in-out;
          animation-iteration-count: infinite;
        }
      `}</style>
      <span className="timer-flame-glow" />
      {TIMER_FLAMES.map((flame, i) => (
        <span
          key={i}
          className="timer-flame"
          style={{
            left: flame.left,
            width: flame.width,
            height: flame.height,
            opacity: flame.big ? 0.85 : 0.7,
            filter: flame.big ? "blur(1px)" : "blur(2px)",
            animationDuration: flame.duration,
            animationDelay: flame.delay,
          }}
        />
      ))}
    </div>
  );
}

const TIMER_CLOUDS: { top: string; size: "sm" | "md" | "lg"; duration: string; delay: string }[] = [
  { top: "9%", size: "md", duration: "75s", delay: "0s" },
  { top: "20%", size: "sm", duration: "95s", delay: "20s" },
  { top: "4%", size: "lg", duration: "115s", delay: "45s" },
  { top: "16%", size: "sm", duration: "85s", delay: "60s" },
];

function TimerNightSky() {
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-0 overflow-hidden">
      <style>{`
        @keyframes timer-moon-glow {
          0%, 100% { opacity: 0.55; }
          50% { opacity: 0.75; }
        }
        @keyframes timer-cloud-drift {
          0% { transform: translateX(-30vw); }
          100% { transform: translateX(130vw); }
        }
        .timer-sky-tint {
          position: absolute;
          inset: 0;
          background: radial-gradient(ellipse 26% 20% at 84% 10%, rgba(30, 41, 59, 0.16), rgba(30, 41, 59, 0) 75%);
        }
        .timer-moon {
          position: absolute;
          top: 8%;
          right: 10%;
          width: 72px;
          height: 72px;
          border-radius: 9999px;
          background: radial-gradient(circle at 35% 35%, #fffbea 0%, #fde68a 55%, #fbbf24 100%);
          box-shadow:
            0 0 40px 18px rgba(253, 230, 138, 0.32),
            0 0 90px 40px rgba(251, 191, 36, 0.16);
          animation: timer-moon-glow 6s ease-in-out infinite;
        }
        .timer-cloud {
          position: absolute;
          border-radius: 9999px;
          filter: blur(5px);
          animation-name: timer-cloud-drift;
          animation-timing-function: linear;
          animation-iteration-count: infinite;
        }
        .timer-cloud-sm {
          width: 46px;
          height: 18px;
          background: rgba(241, 245, 249, 0.5);
          box-shadow:
            18px -8px 0 -3px rgba(241, 245, 249, 0.5),
            -16px -5px 0 -4px rgba(241, 245, 249, 0.4);
        }
        .timer-cloud-md {
          width: 64px;
          height: 24px;
          background: rgba(241, 245, 249, 0.48);
          box-shadow:
            26px -10px 0 -3px rgba(241, 245, 249, 0.48),
            -22px -6px 0 -5px rgba(241, 245, 249, 0.38),
            44px 3px 0 -8px rgba(241, 245, 249, 0.32);
        }
        .timer-cloud-lg {
          width: 84px;
          height: 30px;
          background: rgba(241, 245, 249, 0.45);
          box-shadow:
            34px -12px 0 -4px rgba(241, 245, 249, 0.45),
            -28px -7px 0 -6px rgba(241, 245, 249, 0.35),
            56px 4px 0 -10px rgba(241, 245, 249, 0.3);
        }
      `}</style>
      <span className="timer-sky-tint" />
      <span className="timer-moon" />
      {TIMER_CLOUDS.map((cloud, i) => (
        <span
          key={i}
          className={`timer-cloud timer-cloud-${cloud.size}`}
          style={{
            top: cloud.top,
            animationDuration: cloud.duration,
            animationDelay: cloud.delay,
          }}
        />
      ))}
    </div>
  );
}

function PomodoroTimer({
  mode,
  setMode,
  secondsLeft,
  setIsRunning,
  timeUp,
  cyclesCompleted,
  start,
  reset,
  startTest,
}: ReturnType<typeof usePomodoroTimer>) {
  return (
    <div className="relative flex flex-1 w-full flex-col items-center justify-center overflow-hidden">
      <TimerNightSky />
      <TimerFlames />

      {/* Subtle scrim behind the Start/Pause/Reset row and cycle-count text
          for extra contrast. Fades to fully transparent at both the top and
          bottom edges of the section so it never shows a hard seam, and stays
          out of the very bottom strip so the fire's base glow stays vivid. */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-10 bg-[linear-gradient(to_bottom,transparent_0%,transparent_55%,rgba(255,255,255,0.5)_78%,rgba(255,255,255,0.15)_92%,transparent_100%)] dark:bg-[linear-gradient(to_bottom,transparent_0%,transparent_55%,rgba(0,0,0,0.5)_78%,rgba(0,0,0,0.15)_92%,transparent_100%)]"
      />

      <div className="relative z-20 flex flex-col items-center gap-8">
        <div className="flex items-center gap-3">
          {MODES.map((m) => (
            <button
              key={m.id}
              onClick={() => setMode(m.id)}
              className={`rounded-full px-6 py-3 text-lg font-medium transition-colors ${
                mode === m.id
                  ? "bg-foreground text-background"
                  : "text-zinc-600 hover:bg-black/[.04] dark:text-zinc-400 dark:hover:bg-white/[.08]"
              }`}
            >
              {m.label}
            </button>
          ))}
          <button
            onClick={startTest}
            className="rounded-full border border-dashed border-black/20 px-3 py-1 text-xs font-medium text-zinc-500 transition-colors hover:bg-black/[.04] dark:border-white/20 dark:text-zinc-400 dark:hover:bg-white/[.08]"
          >
            Test (5s)
          </button>
        </div>

        <h1 className="text-2xl font-semibold text-black dark:text-zinc-50">
          {HEADINGS.timer}
        </h1>

        <div className="text-[clamp(6rem,20vw,16rem)] leading-none font-mono font-bold tabular-nums text-black dark:text-zinc-50">
          {formatTime(secondsLeft)}
        </div>

        {timeUp && (
          <p className="text-lg font-medium text-black dark:text-zinc-50">Time&apos;s up!</p>
        )}

        <div className="flex gap-4">
          <button
            onClick={start}
            className="rounded-full bg-foreground px-8 py-4 text-lg font-medium text-background"
          >
            Start
          </button>
          <button
            onClick={() => setIsRunning(false)}
            className="rounded-full border border-black/[.08] px-8 py-4 text-lg font-medium text-black dark:border-white/[.145] dark:text-zinc-50"
          >
            Pause
          </button>
          <button
            onClick={reset}
            className="rounded-full border border-black/[.08] px-8 py-4 text-lg font-medium text-black dark:border-white/[.145] dark:text-zinc-50"
          >
            Reset
          </button>
        </div>

        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          {cyclesCompleted} cycle{cyclesCompleted === 1 ? "" : "s"} completed today
        </p>
      </div>
    </div>
  );
}

type TaskCategory = "Ibodat" | "Study" | "Sport";

const TASK_CATEGORIES: TaskCategory[] = ["Ibodat", "Study", "Sport"];

const CATEGORY_ACCENTS: Record<TaskCategory, string> = {
  Ibodat: "#5fd39a",
  Study: "#6ba9f0",
  Sport: "#f0a35e",
};

function hexToRgba(hex: string, alpha: number) {
  const value = hex.replace("#", "");
  const r = parseInt(value.slice(0, 2), 16);
  const g = parseInt(value.slice(2, 4), 16);
  const b = parseInt(value.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function MoonStarsIcon({ color }: { color: string }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M20 14.5A8.5 8.5 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z"
        fill={color}
      />
      <path
        d="M17 2.8l.55 1.35 1.35.55-1.35.55-.55 1.35-.55-1.35-1.35-.55 1.35-.55L17 2.8Z"
        fill={color}
      />
      <circle cx="21" cy="8.5" r="0.9" fill={color} />
    </svg>
  );
}

function BookIcon({ color }: { color: string }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M4 5.5C4 4.67 4.67 4 5.5 4H11v16H5.5A1.5 1.5 0 0 1 4 18.5v-13Z"
        stroke={color}
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <path
        d="M20 5.5c0-.83-.67-1.5-1.5-1.5H13v16h5.5c.83 0 1.5-.67 1.5-1.5v-13Z"
        stroke={color}
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function RunningIcon({ color }: { color: string }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="14.5" cy="4.3" r="1.8" fill={color} />
      <path
        d="M9 21l2.2-4.8-2-2.3 1-4.4 3.6 1 1.4 3.1 3.3 1.1"
        stroke={color}
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
      <path
        d="M8 13.4l-3 1.4M13.6 10.8l2.6-2.6M6.5 21l2.8-3.4"
        stroke={color}
        strokeWidth="1.7"
        strokeLinecap="round"
        fill="none"
      />
    </svg>
  );
}

const CATEGORY_ICONS: Record<TaskCategory, (props: { color: string }) => React.JSX.Element> = {
  Ibodat: MoonStarsIcon,
  Study: BookIcon,
  Sport: RunningIcon,
};

type Task = {
  id: number;
  text: string;
  done: boolean;
  category: TaskCategory;
};

const EMPTY_TASKS: Task[] = [];

function TaskList() {
  const [tasks, setTasks] = useLocalStorageState<Task[]>(STORAGE_KEYS.tasks, EMPTY_TASKS);
  const [newTaskText, setNewTaskText] = useState("");
  const [newTaskCategory, setNewTaskCategory] = useState<TaskCategory>("Ibodat");

  const addTask = () => {
    const text = newTaskText.trim();
    if (!text) return;
    setTasks((prev) => [
      ...prev,
      { id: Date.now(), text, done: false, category: newTaskCategory },
    ]);
    setNewTaskText("");
  };

  const toggleTask = (id: number) => {
    setTasks((prev) =>
      prev.map((task) => (task.id === id ? { ...task, done: !task.done } : task))
    );
  };

  const deleteTask = (id: number) => {
    setTasks((prev) => prev.filter((task) => task.id !== id));
  };

  const newTaskAccent = CATEGORY_ACCENTS[newTaskCategory];

  return (
    <div className="flex w-full flex-1 flex-col items-center gap-6 rounded-2xl bg-[#0f1420] px-6 py-10">
      <h1 className="text-2xl font-semibold text-zinc-50">{HEADINGS.tasks}</h1>

      <div className="flex w-full max-w-2xl flex-col gap-3">
        <div className="flex w-full gap-2">
          <input
            type="text"
            value={newTaskText}
            onChange={(e) => setNewTaskText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") addTask();
            }}
            placeholder="Add a task..."
            className="flex-1 rounded-full border border-white/10 bg-white/5 px-5 py-3 text-lg text-zinc-50 placeholder:text-zinc-500 outline-none focus:border-white/25"
          />
          <button
            onClick={addTask}
            style={{ backgroundColor: newTaskAccent }}
            className="rounded-full px-6 py-3 text-lg font-medium text-[#0f1420] transition-opacity hover:opacity-90"
          >
            Add
          </button>
        </div>

        <div className="flex gap-2">
          {TASK_CATEGORIES.map((category) => {
            const accent = CATEGORY_ACCENTS[category];
            const selected = newTaskCategory === category;
            return (
              <button
                key={category}
                onClick={() => setNewTaskCategory(category)}
                style={
                  selected
                    ? { backgroundColor: accent, color: "#0f1420" }
                    : { borderColor: hexToRgba(accent, 0.4), color: accent }
                }
                className={`rounded-full px-4 py-1.5 text-base font-medium transition-colors ${
                  selected ? "" : "border bg-white/5"
                }`}
              >
                {category}
              </button>
            );
          })}
        </div>
      </div>

      <div className="grid w-full grid-cols-1 gap-6 md:grid-cols-3">
        {TASK_CATEGORIES.map((category) => {
          const accent = CATEGORY_ACCENTS[category];
          const Icon = CATEGORY_ICONS[category];
          const categoryTasks = tasks.filter((task) => task.category === category);
          const remainingCount = categoryTasks.filter((task) => !task.done).length;

          return (
            <div
              key={category}
              style={{
                borderColor: hexToRgba(accent, 0.35),
                backgroundColor: hexToRgba(accent, 0.08),
              }}
              className="flex w-full flex-col gap-3 rounded-2xl border p-4"
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Icon color={accent} />
                  <h2 className="text-lg font-semibold" style={{ color: accent }}>
                    {category}
                  </h2>
                </div>
                <p className="text-sm text-zinc-400">
                  {remainingCount} task{remainingCount === 1 ? "" : "s"} left
                </p>
              </div>

              <ul className="flex w-full flex-col gap-2">
                {categoryTasks.map((task) => (
                  <li
                    key={task.id}
                    className="flex items-center gap-3 rounded-lg bg-white/5 px-4 py-3"
                  >
                    <input
                      type="checkbox"
                      checked={task.done}
                      onChange={() => toggleTask(task.id)}
                      style={{ accentColor: accent, borderColor: accent }}
                      className="h-5 w-5 rounded border-2 bg-transparent"
                    />
                    <span
                      className={`flex-1 text-lg ${
                        task.done ? "text-zinc-500 line-through" : "text-zinc-50"
                      }`}
                    >
                      {task.text}
                    </span>
                    <button
                      onClick={() => deleteTask(task.id)}
                      className="text-sm text-zinc-400 hover:text-red-400"
                    >
                      Delete
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>
    </div>
  );
}

type VocabSetId = "en-uz" | "en-ru" | "ru-uz";

type VocabCard = {
  front: string;
  back: string;
};

const VOCAB_SET_INFO: {
  id: VocabSetId;
  label: string;
  frontLabel: string;
  backLabel: string;
  frontCode: string;
  backCode: string;
}[] = [
  {
    id: "en-uz",
    label: "English - Uzbek",
    frontLabel: "English",
    backLabel: "Uzbek",
    frontCode: "EN",
    backCode: "UZ",
  },
  {
    id: "en-ru",
    label: "English - Russian",
    frontLabel: "English",
    backLabel: "Russian",
    frontCode: "EN",
    backCode: "RU",
  },
  {
    id: "ru-uz",
    label: "Russian - Uzbek",
    frontLabel: "Russian",
    backLabel: "Uzbek",
    frontCode: "RU",
    backCode: "UZ",
  },
];

const SET_ACCENTS: Record<VocabSetId, string> = {
  "en-uz": "#6ba9f0",
  "en-ru": "#b98ef0",
  "ru-uz": "#f08e8e",
};

const INITIAL_VOCAB_CARDS: Record<VocabSetId, VocabCard[]> = {
  "en-uz": [
    { front: "hello", back: "salom" },
    { front: "water", back: "suv" },
    { front: "book", back: "kitob" },
    { front: "friend", back: "do'st" },
    { front: "house", back: "uy" },
  ],
  "en-ru": [
    { front: "hello", back: "привет" },
    { front: "water", back: "вода" },
    { front: "book", back: "книга" },
    { front: "friend", back: "друг" },
    { front: "house", back: "дом" },
  ],
  "ru-uz": [
    { front: "привет", back: "salom" },
    { front: "вода", back: "suv" },
    { front: "книга", back: "kitob" },
    { front: "друг", back: "do'st" },
    { front: "дом", back: "uy" },
  ],
};

function Flashcards() {
  const [setId, setSetId] = useState<VocabSetId>("en-uz");
  const [cardsBySet, setCardsBySet] = useLocalStorageState<Record<VocabSetId, VocabCard[]>>(
    STORAGE_KEYS.flashcards,
    INITIAL_VOCAB_CARDS
  );
  const [cardIndex, setCardIndex] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const [newFront, setNewFront] = useState("");
  const [newBack, setNewBack] = useState("");
  const [knownCount, setKnownCount] = useState(0);
  const [unknownCount, setUnknownCount] = useState(0);

  const activeSetInfo = VOCAB_SET_INFO.find((s) => s.id === setId)!;
  const activeCards = cardsBySet[setId];
  const card = activeCards[cardIndex];

  const selectSet = (nextSetId: VocabSetId) => {
    setSetId(nextSetId);
    setCardIndex(0);
    setFlipped(false);
    setKnownCount(0);
    setUnknownCount(0);
  };

  const goPrevious = () => {
    if (activeCards.length === 0) return;
    setCardIndex((prev) => (prev - 1 + activeCards.length) % activeCards.length);
    setFlipped(false);
  };

  const goNext = () => {
    if (activeCards.length === 0) return;
    setCardIndex((prev) => (prev + 1) % activeCards.length);
    setFlipped(false);
  };

  const shuffleCards = () => {
    setCardsBySet((prev) => {
      const shuffled = [...prev[setId]];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      return { ...prev, [setId]: shuffled };
    });
    setCardIndex(0);
    setFlipped(false);
    setKnownCount(0);
    setUnknownCount(0);
  };

  const markKnown = () => {
    setKnownCount((prev) => prev + 1);
    goNext();
  };

  const markUnknown = () => {
    setUnknownCount((prev) => prev + 1);
    goNext();
  };

  const addCard = () => {
    const front = newFront.trim();
    const back = newBack.trim();
    if (!front || !back) return;
    setCardsBySet((prev) => ({
      ...prev,
      [setId]: [...prev[setId], { front, back }],
    }));
    setNewFront("");
    setNewBack("");
  };

  const deleteCard = () => {
    const updatedCards = activeCards.filter((_, i) => i !== cardIndex);
    setCardsBySet((prev) => ({ ...prev, [setId]: updatedCards }));
    setCardIndex((prev) => Math.min(prev, Math.max(updatedCards.length - 1, 0)));
    setFlipped(false);
  };

  const accent = SET_ACCENTS[setId];

  return (
    <div className="flex w-full flex-1 flex-col items-center gap-6 rounded-2xl bg-[#0f1420] px-6 py-10">
      <style>{`
        .flashcard-scene { perspective: 1400px; }
        .flashcard-flip {
          position: relative;
          width: 100%;
          height: 100%;
          transition: transform 0.5s ease;
          transform-style: preserve-3d;
        }
        .flashcard-flip.is-flipped { transform: rotateY(180deg); }
        .flashcard-face {
          position: absolute;
          inset: 0;
          backface-visibility: hidden;
          -webkit-backface-visibility: hidden;
        }
        .flashcard-face-back { transform: rotateY(180deg); }
      `}</style>

      <div className="flex gap-3">
        {VOCAB_SET_INFO.map((s) => {
          const setAccent = SET_ACCENTS[s.id];
          const selected = setId === s.id;
          return (
            <button
              key={s.id}
              onClick={() => selectSet(s.id)}
              style={
                selected
                  ? { backgroundColor: setAccent, color: "#0f1420" }
                  : { borderColor: hexToRgba(setAccent, 0.45), color: setAccent }
              }
              className={`rounded-full px-5 py-2.5 text-lg font-medium transition-colors ${
                selected ? "" : "border bg-white/5"
              }`}
            >
              {s.label}
            </button>
          );
        })}
      </div>

      <h1 className="text-2xl font-semibold text-zinc-50">{HEADINGS.flashcards}</h1>

      {card ? (
        <button
          onClick={() => setFlipped((prev) => !prev)}
          className="flashcard-scene relative h-64 w-full max-w-xl"
        >
          <div className={`flashcard-flip ${flipped ? "is-flipped" : ""}`}>
            <div
              className="flashcard-face flex flex-col items-center justify-center rounded-2xl border px-6 shadow-2xl shadow-black/40"
              style={{
                borderColor: accent,
                background: "linear-gradient(160deg, #1a2133 0%, #0f1420 100%)",
              }}
            >
              <span className="absolute left-5 top-4 text-xs font-medium text-zinc-500">
                tap to flip
              </span>
              <span
                className="absolute right-5 top-4 rounded-full border px-2 py-0.5 text-xs font-semibold"
                style={{ borderColor: hexToRgba(accent, 0.5), color: accent }}
              >
                {activeSetInfo.frontCode}
              </span>
              <span className="text-[clamp(2.5rem,7vw,5rem)] font-bold text-zinc-50">
                {card.front}
              </span>
            </div>

            <div
              className="flashcard-face flashcard-face-back flex flex-col items-center justify-center rounded-2xl border px-6 shadow-2xl shadow-black/40"
              style={{
                borderColor: accent,
                background: "linear-gradient(160deg, #1a2133 0%, #0f1420 100%)",
              }}
            >
              <span className="absolute left-5 top-4 text-xs font-medium text-zinc-500">
                tap to flip
              </span>
              <span
                className="absolute right-5 top-4 rounded-full border px-2 py-0.5 text-xs font-semibold"
                style={{ borderColor: hexToRgba(accent, 0.5), color: accent }}
              >
                {activeSetInfo.backCode}
              </span>
              <span className="text-[clamp(2.5rem,7vw,5rem)] font-bold text-zinc-50">
                {card.back}
              </span>
            </div>
          </div>
        </button>
      ) : (
        <div
          className="flex h-64 w-full max-w-xl items-center justify-center rounded-2xl border px-6 text-lg text-zinc-500 shadow-2xl shadow-black/40"
          style={{
            borderColor: hexToRgba(accent, 0.4),
            background: "linear-gradient(160deg, #1a2133 0%, #0f1420 100%)",
          }}
        >
          No cards yet — add one below
        </div>
      )}

      {flipped && card && (
        <div className="flex gap-4">
          <button
            onClick={markKnown}
            className="rounded-full border border-[#5fd39a]/40 bg-[#5fd39a]/10 px-6 py-3 text-lg font-medium text-[#5fd39a] transition-colors hover:bg-[#5fd39a]/20"
          >
            I know
          </button>
          <button
            onClick={markUnknown}
            className="rounded-full border border-[#f08e8e]/40 bg-[#f08e8e]/10 px-6 py-3 text-lg font-medium text-[#f08e8e] transition-colors hover:bg-[#f08e8e]/20"
          >
            Don&apos;t know
          </button>
        </div>
      )}

      <p className="text-sm text-zinc-400">
        Card {activeCards.length === 0 ? 0 : cardIndex + 1} of {activeCards.length}
      </p>

      <p className="text-sm text-zinc-400">
        Known: {knownCount} · Unknown: {unknownCount}
      </p>

      <div className="flex gap-4">
        <button
          onClick={goPrevious}
          disabled={activeCards.length === 0}
          className="rounded-full border border-white/10 bg-white/5 px-6 py-3 text-lg font-medium text-zinc-50 transition-colors hover:bg-white/10 disabled:opacity-40"
        >
          Previous
        </button>
        <button
          onClick={goNext}
          disabled={activeCards.length === 0}
          className="rounded-full border border-white/10 bg-white/5 px-6 py-3 text-lg font-medium text-zinc-50 transition-colors hover:bg-white/10 disabled:opacity-40"
        >
          Next
        </button>
        <button
          onClick={shuffleCards}
          disabled={activeCards.length === 0}
          className="rounded-full border border-white/10 bg-white/5 px-6 py-3 text-lg font-medium text-zinc-50 transition-colors hover:bg-white/10 disabled:opacity-40"
        >
          Shuffle
        </button>
        <button
          onClick={deleteCard}
          disabled={activeCards.length === 0}
          className="rounded-full border border-red-500/40 bg-red-500/10 px-6 py-3 text-lg font-medium text-red-400 transition-colors hover:bg-red-500/20 disabled:opacity-40"
        >
          Delete
        </button>
      </div>

      <div className="flex w-full max-w-md flex-col items-center gap-2 border-t border-white/10 pt-6">
        <p className="text-sm text-zinc-400">Add a new card to {activeSetInfo.label}</p>
        <div className="flex w-full gap-2">
          <input
            type="text"
            value={newFront}
            onChange={(e) => setNewFront(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") addCard();
            }}
            placeholder={activeSetInfo.frontLabel}
            className="flex-1 rounded-full border border-white/10 bg-white/5 px-5 py-3 text-lg text-zinc-50 placeholder:text-zinc-500 outline-none focus:border-white/25"
          />
          <input
            type="text"
            value={newBack}
            onChange={(e) => setNewBack(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") addCard();
            }}
            placeholder={activeSetInfo.backLabel}
            className="flex-1 rounded-full border border-white/10 bg-white/5 px-5 py-3 text-lg text-zinc-50 placeholder:text-zinc-500 outline-none focus:border-white/25"
          />
          <button
            onClick={addCard}
            style={{ backgroundColor: accent }}
            className="rounded-full px-6 py-3 text-lg font-medium text-[#0f1420] transition-opacity hover:opacity-90"
          >
            Add Card
          </button>
        </div>
      </div>
    </div>
  );
}

export default function Home() {
  const [activeSection, setActiveSection] = useState<Section>("timer");
  const timer = usePomodoroTimer();

  return (
    <div className="flex flex-col flex-1 items-center bg-zinc-50 font-sans dark:bg-black">
      <nav className="flex w-full justify-center gap-2 border-b border-black/[.08] bg-white px-4 py-3 dark:border-white/[.145] dark:bg-black">
        {SECTIONS.map((section) => (
          <button
            key={section.id}
            onClick={() => setActiveSection(section.id)}
            className={`rounded-full px-5 py-2 text-sm font-medium transition-colors ${
              activeSection === section.id
                ? "bg-foreground text-background"
                : "text-zinc-600 hover:bg-black/[.04] dark:text-zinc-400 dark:hover:bg-white/[.08]"
            }`}
          >
            {section.label}
          </button>
        ))}
      </nav>

      <main className="flex flex-1 w-full items-center justify-center">
        {activeSection === "timer" ? (
          <PomodoroTimer {...timer} />
        ) : activeSection === "tasks" ? (
          <TaskList />
        ) : (
          <Flashcards />
        )}
      </main>
    </div>
  );
}
