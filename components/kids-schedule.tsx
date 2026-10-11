import { cn } from "@/lib/utils";

export type KidsScheduleDay = {
  date: string;
  morningCarer: string;
  afternoonCarer: string | null;
  notes: string | null;
};

// Stable colour per carer. Falls through to a neutral default for anyone
// we haven't met yet.
const CARER_COLOUR: Record<string, string> = {
  Estelle: "bg-rose-100 text-rose-900 dark:bg-rose-950/60 dark:text-rose-200",
  George: "bg-sky-100 text-sky-900 dark:bg-sky-950/60 dark:text-sky-200",
  Hosca: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200",
  "Granny & Grandad":
    "bg-amber-100 text-amber-900 dark:bg-amber-950/60 dark:text-amber-200",
  School: "bg-muted text-muted-foreground",
};

function colourFor(name: string): string {
  if (CARER_COLOUR[name]) return CARER_COLOUR[name];
  return "bg-violet-100 text-violet-900 dark:bg-violet-950/60 dark:text-violet-200";
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri"] as const;

// Returns the Mon-Fri calendar week containing `start` as 5 ISO dates.
function weekdayDates(start: string): string[] {
  const d = new Date(`${start}T00:00:00`);
  // Snap back to Monday of the containing week.
  const dow = (d.getDay() + 6) % 7; // 0 = Mon ... 6 = Sun
  d.setDate(d.getDate() - dow);
  const out: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(
      2,
      "0"
    )}-${String(d.getDate()).padStart(2, "0")}`;
    out.push(iso);
    d.setDate(d.getDate() + 1);
  }
  return out;
}

// Compact weekly strip for the kids' care arrangements. If no childcare rows
// are supplied, every weekday shows "School". Where rows exist for the week,
// the School pill is replaced with morning/afternoon carer pills.
export function KidsSchedule({
  weekStart,
  rows,
}: {
  weekStart: string;
  rows: KidsScheduleDay[];
}) {
  const dates = weekdayDates(weekStart);
  const map = new Map(rows.map((r) => [r.date, r]));
  const anyHoliday = rows.length > 0;

  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">
        {anyHoliday
          ? "Half-term week — holiday care arrangement"
          : "At school"}
      </p>
      <div className="grid grid-cols-5 gap-1.5 sm:gap-2">
        {dates.map((iso, i) => {
          const row = map.get(iso);
          const day = Number(iso.slice(-2));
          const headline = `${WEEKDAYS[i]} ${day}`;
          if (!row) {
            return (
              <div
                key={iso}
                className="flex flex-col rounded-md border p-2"
              >
                <span className="text-[11px] font-medium text-muted-foreground">
                  {headline}
                </span>
                <span
                  className={cn(
                    "mt-1 rounded px-1.5 py-0.5 text-center text-[11px] font-medium",
                    CARER_COLOUR.School
                  )}
                >
                  School
                </span>
              </div>
            );
          }
          const am = row.morningCarer;
          const pm = row.afternoonCarer ?? row.morningCarer;
          const same = am === pm;
          return (
            <div
              key={iso}
              className="flex flex-col rounded-md border border-amber-300 bg-amber-50/40 p-2 dark:border-amber-800 dark:bg-amber-950/20"
            >
              <span className="text-[11px] font-medium text-amber-900 dark:text-amber-200">
                {headline}
              </span>
              {same ? (
                <span
                  className={cn(
                    "mt-1 rounded px-1.5 py-0.5 text-center text-[11px] font-medium",
                    colourFor(am)
                  )}
                >
                  {am}
                </span>
              ) : (
                <div className="mt-1 flex flex-col gap-0.5">
                  <span
                    className={cn(
                      "rounded px-1.5 py-0.5 text-center text-[11px] font-medium",
                      colourFor(am)
                    )}
                  >
                    AM {am}
                  </span>
                  <span
                    className={cn(
                      "rounded px-1.5 py-0.5 text-center text-[11px] font-medium",
                      colourFor(pm)
                    )}
                  >
                    PM {pm}
                  </span>
                </div>
              )}
              {row.notes && (
                <span className="mt-1 text-[10px] italic text-muted-foreground">
                  {row.notes}
                </span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
