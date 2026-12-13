import type { Task } from '../domain/task.ts'

export type RoutineKind = 'class' | 'available' | 'break'
export type Routine = {
  id: string; title: string; kind: RoutineKind; weekdays: number[]
  start: string; end: string; location: string; items: string[]; enabled: boolean
  weekCycle?: 'weekly' | 'odd' | 'even'
  /** Monday of school week 1, explicit for alternating schedules. */
  weekAnchor?: string
  /** Verified timetable information; separate from the packing checklist. */
  courseInfo?: { period: string; teacher: string; classGroup: string; note: string }
  /** Present only on the read projection of a single-date fixed event. */
  sourceDate?: string
}
export type DayEvent = { id: string; title: string; date: string; start: string; end: string; location: string; items: string[] }
/** A weekday snapshot; manual template saves refresh future dates, assistant edits require explicit synchronization. */
export type DayTemplateOverride = { date: string; sourceWeekday: number; routines: Routine[] }
export type DayException = { date: string; kind: 'holiday' | 'free-day' | 'cancelled' | 'off-campus' | 'rescheduled' | 'restored'; sourceWeekday?: number; routines?: Routine[] }
export type WeekdayRoutineReplacement = {
  routineId: string; title: string; kind: RoutineKind; location?: string; items?: string[]
}
export type PlanBlock = { id: string; taskId: string; date: string; start: string; end: string; locked: boolean; horizonGroupId?: string; horizonGroupTitle?: string }
export type TaskPreparation = {
  items: string[]; preparation: string; needsSubmission: boolean; submittedAt: string | null
}
export type PlannerState = {
  firstWeekMonday?: string
  revision: number; timetableConfirmed: boolean; routines: Routine[]; blocks: PlanBlock[]
  details: Record<string, TaskPreparation>; checked: Record<string, string[]>
  dayOverrides?: Record<string, DayTemplateOverride>
  dayExceptions?: Record<string, DayException>
  dayEvents?: DayEvent[]
  /** Read-only API projection of the shared per-session completion history. */
  completedFreeTimeSessions?: Record<string, string>
  /** Read-only projection of Xixi's explanations for placed tasks. The server
   * only includes entries that still match the current schedule and task
   * revision, so stale wording never reaches the workbench. Older servers omit
   * the field; consumers must treat it as optional. */
  scheduleExplanations?: Record<string, string[]>
}
export type PlannerAction =
  | { type: 'set-first-week-monday'; date: string }
  | { type: 'save-routine'; routine: Routine }
  | { type: 'delete-routine'; id: string }
  | { type: 'import-routines'; routines: Routine[] }
  | { type: 'edit-weekday'; weekday: number; replacements: WeekdayRoutineReplacement[]; syncDates: string[] }
  | { type: 'set-day-template'; date: string; sourceWeekday: number }
  | { type: 'remove-day-template'; date: string }
  | { type: 'set-day-exception'; date: string; endDate?: string; kind: DayException['kind']; sourceWeekday?: number }
  | { type: 'clear-day-exception'; date: string }
  | { type: 'save-day-event'; event: DayEvent }
  | { type: 'delete-day-event'; id: string }
  | { type: 'save-block'; block: PlanBlock }
  | { type: 'delete-block'; id: string }
  | { type: 'save-details'; taskId: string; details: TaskPreparation }
  | { type: 'check-item'; date: string; key: string; checked: boolean }
export type PlannerSnapshot = { state: PlannerState; tasks: Task[] }
export type MinuteRange = { start: number; end: number }
export type DayCapacity = {
  available: MinuteRange[]; free: MinuteRange[]; remaining: MinuteRange[]
  totalMin: number; scheduledMin: number; freeMin: number; remainingMin: number
  longestMin: number; unestimatedCount: number; conflicts: string[]
}
export type CarryItem = { key: string; label: string; sources: string[]; suggested: boolean; checked: boolean }
