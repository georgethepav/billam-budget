import "server-only";
import { and, asc, desc, eq, gte, lte, sql, ilike, ne, inArray } from "drizzle-orm";
import { db } from "@/db";
import {
  bankAccounts,
  transactions,
  budgetTargets,
  savingsGoals,
  savingsTransfers,
  subscriptions,
  categoryRules,
  csvImports,
  plannedPayments,
  childcareDays,
} from "@/db/schema";
import {
  weekRange,
  lastWeekRange,
  schoolWeekRange,
  monthRange,
  projectMonthEnd,
  isoDate,
  monthsUntilGoal,
  OUTLOOK_GOAL_DATE,
} from "./dates";
import {
  getIncomeOverridePence,
  getHolidayFundPence,
  getAustraliaFundPence,
} from "./settings";
import { computeOutlook } from "./outlook";

export const VARIABLE_CATEGORIES = [
  "Groceries",
  "Eating Out",
  "Kids",
  "Shopping",
  "Fuel",
  "Transport",
  "Personal",
] as const;

// Ring-fenced holiday spend for the rest of 2026 (excludes the Australia
// trip, which has its own fund below).
// Transactions can be categorised to this so the fund can be tracked.
export const HOLIDAY_2026 = "Holiday 2026";

// The Christmas 2026 / New Year 2027 Australia trip. Its own category so
// flights, parking, accommodation and trip spend are tracked against a trip
// budget instead of reading as overspend elsewhere.
export const AUSTRALIA_TRIP = "Australia 26/27";

export async function getAccounts() {
  return db.select().from(bankAccounts).orderBy(asc(bankAccounts.accountName));
}

export async function getAccountStats() {
  const accounts = await getAccounts();
  const counts = await db
    .select({
      accountId: transactions.accountId,
      count: sql<number>`count(*)`,
    })
    .from(transactions)
    .groupBy(transactions.accountId);
  const lastImports = await db
    .select({
      accountId: csvImports.accountId,
      last: sql<string>`max(${csvImports.importedAt})`,
    })
    .from(csvImports)
    .groupBy(csvImports.accountId);

  const countMap = new Map(counts.map((c) => [c.accountId, Number(c.count)]));
  const lastMap = new Map(lastImports.map((l) => [l.accountId, l.last]));

  return accounts.map((a) => ({
    ...a,
    transactionCount: countMap.get(a.id) ?? 0,
    lastImport: lastMap.get(a.id) ?? null,
  }));
}

export async function getRules() {
  return db.select().from(categoryRules).orderBy(asc(categoryRules.priority));
}

// Net position per account (sum of imported transactions). With full history
// imported this approximates the running balance.
async function accountNets() {
  const rows = await db
    .select({
      accountId: transactions.accountId,
      net: sql<number>`coalesce(sum(${transactions.amountPence}), 0)`,
    })
    .from(transactions)
    .groupBy(transactions.accountId);
  const map = new Map<string, number>();
  for (const r of rows) map.set(r.accountId, Number(r.net));
  return map;
}

// Daily closing balance for the main current account. Each point is the
// running sum of all amount_pence up to and including that day; the dashboard
// already treats this as "the Lloyds Joint balance" so we stay consistent.
// Current (Mon-Fri) school week's childcare arrangements. Empty rows array
// means it's a regular school week and the UI should fall back to the
// default "At school" indicator.
export async function getKidsScheduleThisWeek() {
  const { start, end } = schoolWeekRange();
  const rows = await db
    .select()
    .from(childcareDays)
    .where(
      and(gte(childcareDays.date, start), lte(childcareDays.date, end))
    )
    .orderBy(asc(childcareDays.date));
  return { start, end, rows };
}

export async function getBalanceProgression(): Promise<{
  accountName: string | null;
  points: { date: string; balancePence: number }[];
}> {
  const accounts = await getAccounts();
  const current = accounts.find(
    (a) => a.accountType === "current" && !a.isExcludedFromHouseholdTotals
  );
  if (!current) return { accountName: null, points: [] };

  const rows = await db
    .select({
      date: transactions.transactionDate,
      amount: sql<number>`sum(${transactions.amountPence})`,
    })
    .from(transactions)
    .where(eq(transactions.accountId, current.id))
    .groupBy(transactions.transactionDate)
    .orderBy(asc(transactions.transactionDate));

  const points: { date: string; balancePence: number }[] = [];
  rows.reduce((running, r) => {
    const next = running + Number(r.amount);
    points.push({ date: r.date, balancePence: next });
    return next;
  }, 0);
  return { accountName: current.accountName, points };
}

export type BalanceAnalysis = {
  current: number;
  lowest: { date: string; balancePence: number };
  highest: { date: string; balancePence: number };
  change30: number | null;
  change90: number | null;
  change180: number | null;
  daysInOverdraft: number;
  totalDays: number;
  monthlyChange: { month: string; change: number }[];
  recentTrend: "improving" | "worsening" | "flat";
};

// Pure analysis over the balance progression. Months are month-end deltas.
export function analyseBalance(
  points: { date: string; balancePence: number }[]
): BalanceAnalysis | null {
  if (points.length === 0) return null;
  const last = points[points.length - 1];
  const current = last.balancePence;

  const lowest = points.reduce((a, b) =>
    b.balancePence < a.balancePence ? b : a
  );
  const highest = points.reduce((a, b) =>
    b.balancePence > a.balancePence ? b : a
  );

  function balanceDaysAgo(days: number): number | null {
    const target = new Date(last.date);
    target.setDate(target.getDate() - days);
    const iso = target.toISOString().slice(0, 10);
    // Walk backwards so we find the latest point at or before `iso`.
    for (let i = points.length - 1; i >= 0; i -= 1) {
      if (points[i].date <= iso) return points[i].balancePence;
    }
    return null;
  }

  const bal30 = balanceDaysAgo(30);
  const bal90 = balanceDaysAgo(90);
  const bal180 = balanceDaysAgo(180);

  const daysInOverdraft = points.filter((p) => p.balancePence < 0).length;

  // Month-end running balance per month (last point of each month)
  const monthEnd = new Map<string, number>();
  for (const p of points) {
    monthEnd.set(p.date.slice(0, 7), p.balancePence);
  }
  const months = [...monthEnd.keys()].sort();
  const monthlyChange: { month: string; change: number }[] = [];
  for (let i = 0; i < months.length; i += 1) {
    const prevEnd = i === 0 ? 0 : monthEnd.get(months[i - 1]) ?? 0;
    monthlyChange.push({
      month: months[i],
      change: (monthEnd.get(months[i]) ?? 0) - prevEnd,
    });
  }

  // Trend over the last 3 months: positive sum = improving, negative = worsening.
  const last3 = monthlyChange.slice(-3).reduce((a, m) => a + m.change, 0);
  const recentTrend: "improving" | "worsening" | "flat" =
    Math.abs(last3) < 5000
      ? "flat"
      : last3 > 0
        ? "improving"
        : "worsening";

  return {
    current,
    lowest,
    highest,
    change30: bal30 == null ? null : current - bal30,
    change90: bal90 == null ? null : current - bal90,
    change180: bal180 == null ? null : current - bal180,
    daysInOverdraft,
    totalDays: points.length,
    monthlyChange,
    recentTrend,
  };
}

export type OverdraftProjection = {
  monthlyLows: { month: string; lowPence: number }[];
  // Linear-fit slope on the last 6 monthly lows, in pence per month.
  slopePencePerMonth: number;
  // ISO YYYY-MM-01 for the projected month that the monthly low crosses 0.
  projectedClearMonth: string | null;
  // Short human-readable state.
  status: "out" | "improving" | "flat" | "worsening";
};

// Project when the MONTHLY LOW point of the running balance crosses zero.
// Pure maths: fits a line to the last 6 months of per-month-minimum balances
// and extrapolates. Returns null if we have no data to work with.
export function projectOverdraftClearance(
  points: { date: string; balancePence: number }[]
): OverdraftProjection | null {
  if (points.length === 0) return null;

  const lowByMonth = new Map<string, number>();
  for (const p of points) {
    const month = p.date.slice(0, 7);
    const prev = lowByMonth.get(month);
    if (prev == null || p.balancePence < prev) lowByMonth.set(month, p.balancePence);
  }
  const monthlyLows = [...lowByMonth.entries()]
    .map(([month, lowPence]) => ({ month, lowPence }))
    .sort((a, b) => a.month.localeCompare(b.month));

  const recent = monthlyLows.slice(-6);
  if (recent.length === 0) return null;

  // If every recent month's low is already >= 0, you're out at the low point.
  if (recent.every((m) => m.lowPence >= 0)) {
    return {
      monthlyLows,
      slopePencePerMonth: 0,
      projectedClearMonth: null,
      status: "out",
    };
  }

  // Fit y = slope*x + intercept to (index, low) across the recent months.
  const n = recent.length;
  if (n < 2) {
    return {
      monthlyLows,
      slopePencePerMonth: 0,
      projectedClearMonth: null,
      status: "flat",
    };
  }
  const meanX = (n - 1) / 2;
  const meanY = recent.reduce((a, m) => a + m.lowPence, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i += 1) {
    num += (i - meanX) * (recent[i].lowPence - meanY);
    den += (i - meanX) ** 2;
  }
  const slope = den === 0 ? 0 : num / den;
  const intercept = meanY - slope * meanX;

  if (slope <= 500) {
    // Treat under +£5/month as effectively flat.
    return {
      monthlyLows,
      slopePencePerMonth: slope,
      projectedClearMonth: null,
      status: slope < -500 ? "worsening" : "flat",
    };
  }

  // Solve slope*x + intercept = 0 for x (months from recent[0]).
  const zeroX = -intercept / slope;
  const latestX = n - 1;
  // If the fit says we've already crossed, call it out.
  if (zeroX <= latestX) {
    return {
      monthlyLows,
      slopePencePerMonth: slope,
      projectedClearMonth: null,
      status: "out",
    };
  }

  const anchor = new Date(`${recent[0].month}-01T00:00:00`);
  const monthsAhead = Math.ceil(zeroX);
  const projected = new Date(anchor);
  projected.setMonth(projected.getMonth() + monthsAhead);
  const projectedClearMonth = `${projected.getFullYear()}-${String(
    projected.getMonth() + 1
  ).padStart(2, "0")}-01`;
  return {
    monthlyLows,
    slopePencePerMonth: slope,
    projectedClearMonth,
    status: "improving",
  };
}

// Average monthly overdraft interest actually charged, so we can tell the user
// what clearing the overdraft would save them.
export async function getAverageMonthlyOverdraftInterestPence(): Promise<number> {
  const rows = await db
    .select({
      total: sql<number>`coalesce(sum(abs(${transactions.amountPence})), 0)`,
      months: sql<number>`count(distinct to_char(${transactions.transactionDate}::date, 'YYYY-MM'))`,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.category, "Finance"),
        eq(transactions.subcategory, "Overdraft Interest")
      )
    );
  const total = Number(rows[0]?.total ?? 0);
  const months = Number(rows[0]?.months ?? 0);
  return months > 0 ? Math.round(total / months) : 0;
}

export async function getHouseholdPosition() {
  const accounts = await getAccounts();
  const nets = await accountNets();
  const transfers = await db
    .select({
      total: sql<number>`coalesce(sum(${savingsTransfers.amountPence}), 0)`,
    })
    .from(savingsTransfers);
  const manualSavings = Number(transfers[0]?.total ?? 0);

  let currentBalance = 0;
  let savingsBalance = manualSavings;
  for (const a of accounts) {
    if (a.isExcludedFromHouseholdTotals) continue;
    const net = nets.get(a.id) ?? 0;
    if (a.accountType === "savings") savingsBalance += net;
    else currentBalance += net;
  }

  const current = accounts.find(
    (a) => a.accountType === "current" && !a.isExcludedFromHouseholdTotals
  );

  return {
    lloydsBalancePence: current ? nets.get(current.id) ?? 0 : currentBalance,
    currentBalancePence: currentBalance,
    savingsBalancePence: savingsBalance,
    netPositionPence: currentBalance + savingsBalance,
  };
}

// Total saved = manual transfers + net of savings accounts (positive only).
export async function getTotalSaved(): Promise<number> {
  const pos = await getHouseholdPosition();
  return Math.max(0, pos.savingsBalancePence);
}

// Allocate total saved across goals in priority order: fill goal 1, then 2...
export async function getSavingsGoalsWithProgress() {
  const goals = await db
    .select()
    .from(savingsGoals)
    .where(eq(savingsGoals.isActive, true))
    .orderBy(asc(savingsGoals.priority));
  let remaining = await getTotalSaved();
  return goals.map((g) => {
    const allocated = Math.min(remaining, g.targetPence);
    remaining -= allocated;
    return {
      ...g,
      allocatedPence: allocated,
      percent: g.targetPence > 0 ? Math.min(100, (allocated / g.targetPence) * 100) : 0,
      complete: allocated >= g.targetPence,
    };
  });
}

// One grouped query for spend-by-category in a date range, instead of N
// sequential spendForCategory() round trips. Returns category -> pence.
async function spendMapForRange(
  start: string,
  end: string
): Promise<Map<string, number>> {
  const rows = await db
    .select({
      category: transactions.category,
      total: sql<number>`coalesce(sum(case when ${transactions.amountPence} < 0 then -${transactions.amountPence} else 0 end), 0)`,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.isExcluded, false),
        gte(transactions.transactionDate, start),
        lte(transactions.transactionDate, end)
      )
    )
    .groupBy(transactions.category);
  const m = new Map<string, number>();
  for (const r of rows) if (r.category) m.set(r.category, Number(r.total));
  return m;
}

// Same, but everything on/after `since` (no upper bound).
async function spendMapSince(since: string): Promise<Map<string, number>> {
  const rows = await db
    .select({
      category: transactions.category,
      total: sql<number>`coalesce(sum(case when ${transactions.amountPence} < 0 then -${transactions.amountPence} else 0 end), 0)`,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.isExcluded, false),
        gte(transactions.transactionDate, since)
      )
    )
    .groupBy(transactions.category);
  const m = new Map<string, number>();
  for (const r of rows) if (r.category) m.set(r.category, Number(r.total));
  return m;
}

export async function getBudgetTargets() {
  return db.select().from(budgetTargets).orderBy(asc(budgetTargets.category));
}

export async function getWeeklyTracker(period: "this" | "last" = "last") {
  const { start, end } =
    period === "last" ? lastWeekRange() : weekRange();
  const [targets, spend] = await Promise.all([
    getBudgetTargets(),
    spendMapForRange(start, end),
  ]);
  const result = ["Eating Out", "Groceries"].map((cat) => {
    const t = targets.find((x) => x.category === cat);
    return {
      category: cat,
      spentPence: spend.get(cat) ?? 0,
      weeklyTargetPence: t?.weeklyTargetPence ?? 0,
    };
  });
  return { start, end, items: result };
}

// Last week's variable spend vs weekly target. The household uploads the
// previous week's export, so last week is the complete, meaningful read that
// drives the dashboard health ring (good/warn/over/danger).
export async function getWeeklyHealth() {
  const w = await getWeeklyTracker("last");
  const spentPence = w.items.reduce((a, i) => a + i.spentPence, 0);
  const targetPence = w.items.reduce((a, i) => a + i.weeklyTargetPence, 0);
  return { start: w.start, end: w.end, spentPence, targetPence, items: w.items };
}

// Headlines: the biggest individual spends this week and any weekly-tracked
// category already over its weekly target.
export async function getHeadlines() {
  const [topSpends, week] = await Promise.all([
    getTopSpendsLastWeek(5),
    getWeeklyTracker("last"),
  ]);
  const overspent = week.items
    .filter(
      (i) => i.weeklyTargetPence > 0 && i.spentPence > i.weeklyTargetPence
    )
    .map((i) => ({
      category: i.category,
      spentPence: i.spentPence,
      targetPence: i.weeklyTargetPence,
      overPence: i.spentPence - i.weeklyTargetPence,
    }));
  return { start: week.start, end: week.end, topSpends, overspent };
}

// Average monthly spend per variable category over the last `months` complete
// calendar months (so the current, partial month doesn't drag the average
// down). Returns a plain object keyed by category -> average pence. It must
// NOT be a Map: this is wrapped in unstable_cache, which JSON-serialises the
// result, and a Map comes back from a cache hit as `{}` (no .get).
export async function getAverageVariableSpendPerMonth(
  months = 3
): Promise<Record<string, number>> {
  const buckets = new Map<string, number[]>();
  const ref = new Date();
  for (let i = 1; i <= months; i += 1) {
    const d = new Date(ref.getFullYear(), ref.getMonth() - i, 1);
    const r = monthRange(d);
    const spend = await spendMapForRange(r.start, r.end);
    for (const cat of VARIABLE_CATEGORIES) {
      const prev = buckets.get(cat) ?? [];
      prev.push(spend.get(cat) ?? 0);
      buckets.set(cat, prev);
    }
  }
  const out: Record<string, number> = {};
  for (const [cat, arr] of buckets) {
    const avg = arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);
    out[cat] = Math.round(avg);
  }
  return out;
}

export async function getMonthlyCategorySpend() {
  const { start, end } = monthRange();
  const [targets, spend] = await Promise.all([
    getBudgetTargets(),
    spendMapForRange(start, end),
  ]);
  const out = VARIABLE_CATEGORIES.map((cat) => {
    const t = targets.find((x) => x.category === cat);
    const spent = spend.get(cat) ?? 0;
    return {
      category: cat,
      spentPence: spent,
      monthlyTargetPence: t?.monthlyTargetPence ?? 0,
      projectedPence: projectMonthEnd(spent),
    };
  });
  return { start, end, items: out };
}

export async function getRecentTransactions(limit = 10) {
  return db
    .select({
      id: transactions.id,
      transactionDate: transactions.transactionDate,
      description: transactions.description,
      amountPence: transactions.amountPence,
      category: transactions.category,
      subcategory: transactions.subcategory,
      isExcluded: transactions.isExcluded,
      accountName: bankAccounts.accountName,
    })
    .from(transactions)
    .innerJoin(bankAccounts, eq(transactions.accountId, bankAccounts.id))
    .orderBy(desc(transactions.transactionDate), desc(transactions.createdAt))
    .limit(limit);
}

// Uncategorised transactions in the last `days` days. This is the main daily
// driver: nothing can be tracked until it is categorised.
export async function getUncategorised(days = 30) {
  const since = new Date();
  since.setDate(since.getDate() - days);
  const sinceIso = isoDate(since);
  const where = and(
    eq(transactions.category, "Uncategorised"),
    eq(transactions.isExcluded, false),
    gte(transactions.transactionDate, sinceIso)
  );
  const [rows, countRows] = await Promise.all([
    db
      .select({
        id: transactions.id,
        transactionDate: transactions.transactionDate,
        description: transactions.description,
        amountPence: transactions.amountPence,
        category: transactions.category,
        accountName: bankAccounts.accountName,
      })
      .from(transactions)
      .innerJoin(bankAccounts, eq(transactions.accountId, bankAccounts.id))
      .where(where)
      .orderBy(desc(transactions.transactionDate))
      .limit(50),
    db
      .select({ count: sql<number>`count(*)` })
      .from(transactions)
      .where(where),
  ]);
  return {
    days,
    total: Number(countRows[0]?.count ?? 0),
    rows,
  };
}

export async function getDaysSinceLastUpload(): Promise<number | null> {
  const rows = await db
    .select({ importedAt: csvImports.importedAt })
    .from(csvImports)
    .orderBy(desc(csvImports.importedAt))
    .limit(1);
  if (rows.length === 0) return null;
  const last = new Date(rows[0].importedAt).getTime();
  return Math.floor((Date.now() - last) / (1000 * 60 * 60 * 24));
}

export type TxFilters = {
  accountId?: string;
  category?: string;
  search?: string;
  dateFrom?: string;
  dateTo?: string;
  minPence?: number;
  maxPence?: number;
  page?: number;
  pageSize?: number;
};

export async function getTransactionsPage(filters: TxFilters) {
  const page = Math.max(1, filters.page ?? 1);
  const pageSize = filters.pageSize ?? 50;
  const conds = [];
  if (filters.accountId) conds.push(eq(transactions.accountId, filters.accountId));
  if (filters.category) conds.push(eq(transactions.category, filters.category));
  if (filters.search)
    conds.push(ilike(transactions.description, `%${filters.search}%`));
  if (filters.dateFrom)
    conds.push(gte(transactions.transactionDate, filters.dateFrom));
  if (filters.dateTo)
    conds.push(lte(transactions.transactionDate, filters.dateTo));
  if (filters.minPence != null)
    conds.push(gte(transactions.amountPence, filters.minPence));
  if (filters.maxPence != null)
    conds.push(lte(transactions.amountPence, filters.maxPence));
  const where = conds.length ? and(...conds) : undefined;

  const [rows, countRows] = await Promise.all([
    db
      .select({
        id: transactions.id,
        accountId: transactions.accountId,
        transactionDate: transactions.transactionDate,
        description: transactions.description,
        amountPence: transactions.amountPence,
        category: transactions.category,
        subcategory: transactions.subcategory,
        isExcluded: transactions.isExcluded,
        isManuallyCategorised: transactions.isManuallyCategorised,
        notes: transactions.notes,
        accountName: bankAccounts.accountName,
      })
      .from(transactions)
      .innerJoin(bankAccounts, eq(transactions.accountId, bankAccounts.id))
      .where(where)
      .orderBy(desc(transactions.transactionDate), desc(transactions.createdAt))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
    db
      .select({ count: sql<number>`count(*)` })
      .from(transactions)
      .where(where),
  ]);

  const total = Number(countRows[0]?.count ?? 0);
  return { rows, total, page, pageSize, pageCount: Math.ceil(total / pageSize) };
}

export async function getCategoryOptions(): Promise<string[]> {
  const rows = await db
    .selectDistinct({ category: categoryRules.category })
    .from(categoryRules);
  const set = new Set<string>([
    "Uncategorised",
    "Income",
    "Transfer",
    HOLIDAY_2026,
    AUSTRALIA_TRIP,
  ]);
  for (const r of rows) set.add(r.category);
  for (const c of VARIABLE_CATEGORIES) set.add(c);
  return [...set].sort();
}

export async function getSubscriptions() {
  return db
    .select()
    .from(subscriptions)
    .orderBy(desc(subscriptions.monthlyCostPence));
}

export async function getRecentImports(limit = 10) {
  return db
    .select({
      id: csvImports.id,
      filename: csvImports.filename,
      importedAt: csvImports.importedAt,
      rowsTotal: csvImports.rowsTotal,
      rowsImported: csvImports.rowsImported,
      rowsSkippedDuplicates: csvImports.rowsSkippedDuplicates,
      rowsUncategorised: csvImports.rowsUncategorised,
      accountName: bankAccounts.accountName,
    })
    .from(csvImports)
    .innerJoin(bankAccounts, eq(csvImports.accountId, bankAccounts.id))
    .orderBy(desc(csvImports.importedAt))
    .limit(limit);
}

export async function getSavingsTransfers() {
  return db
    .select()
    .from(savingsTransfers)
    .orderBy(asc(savingsTransfers.transferDate));
}

// Monthly net spend per category over the last `months` months.
export async function getCategoryMonthlySeries(category: string, months = 6) {
  const rows = await db
    .select({
      month: sql<string>`to_char(${transactions.transactionDate}::date, 'YYYY-MM')`,
      total: sql<number>`coalesce(sum(case when ${transactions.amountPence} < 0 then -${transactions.amountPence} else 0 end), 0)`,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.category, category),
        eq(transactions.isExcluded, false)
      )
    )
    .groupBy(sql`1`)
    .orderBy(sql`1 desc`)
    .limit(months);
  return rows.reverse().map((r) => ({ month: r.month, pence: Number(r.total) }));
}

// Monthly net spend for several categories at once (one grouped query),
// returning the last `months` per category. Replaces N sequential calls.
export async function getCategoryMonthlySeriesBulk(
  categories: string[],
  months = 6
): Promise<Record<string, { month: string; pence: number }[]>> {
  const out: Record<string, { month: string; pence: number }[]> = {};
  for (const c of categories) out[c] = [];
  if (categories.length === 0) return out;

  const rows = await db
    .select({
      category: transactions.category,
      month: sql<string>`to_char(${transactions.transactionDate}::date, 'YYYY-MM')`,
      total: sql<number>`coalesce(sum(case when ${transactions.amountPence} < 0 then -${transactions.amountPence} else 0 end), 0)`,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.isExcluded, false),
        inArray(transactions.category, categories)
      )
    )
    .groupBy(transactions.category, sql`2`)
    .orderBy(sql`2 asc`);

  for (const r of rows) {
    if (!r.category) continue;
    (out[r.category] ??= []).push({
      month: r.month,
      pence: Number(r.total),
    });
  }
  for (const c of Object.keys(out)) out[c] = out[c].slice(-months);
  return out;
}

export async function getAppleBills() {
  return db
    .select({
      transactionDate: transactions.transactionDate,
      amountPence: transactions.amountPence,
      description: transactions.description,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.category, "Subscriptions"),
        eq(transactions.subcategory, "Apple")
      )
    )
    .orderBy(asc(transactions.transactionDate));
}

export async function getInsightsComparison() {
  const cats = await getCategoryOptions();
  const thisMonth = monthRange(new Date());
  const lastMonthDate = new Date();
  lastMonthDate.setMonth(lastMonthDate.getMonth() - 1);
  const lastMonth = monthRange(lastMonthDate);
  const sixMonthsAgo = new Date();
  sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

  const out: {
    category: string;
    thisMonth: number;
    lastMonth: number;
    sixMonthAvg: number;
  }[] = [];

  const [tmMap, lmMap, sixMap] = await Promise.all([
    spendMapForRange(thisMonth.start, thisMonth.end),
    spendMapForRange(lastMonth.start, lastMonth.end),
    spendMapSince(sixMonthsAgo.toISOString().slice(0, 10)),
  ]);

  for (const cat of cats) {
    if (cat === "Income" || cat === "Transfer" || cat === "Uncategorised")
      continue;
    const tm = tmMap.get(cat) ?? 0;
    const lm = lmMap.get(cat) ?? 0;
    const sixTotal = sixMap.get(cat) ?? 0;
    if (tm === 0 && lm === 0 && sixTotal === 0) continue;
    out.push({
      category: cat,
      thisMonth: tm,
      lastMonth: lm,
      sixMonthAvg: Math.round(sixTotal / 6),
    });
  }
  return out.sort((a, b) => b.thisMonth - a.thisMonth);
}

export async function getTopSpendsThisWeek(
  limit = 10,
  period: "this" | "last" = "this"
) {
  const { start, end } = period === "last" ? lastWeekRange() : weekRange();
  return db
    .select({
      transactionDate: transactions.transactionDate,
      description: transactions.description,
      amountPence: transactions.amountPence,
      category: transactions.category,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.isExcluded, false),
        sql`${transactions.amountPence} < 0`,
        gte(transactions.transactionDate, start),
        lte(transactions.transactionDate, end)
      )
    )
    .orderBy(asc(transactions.amountPence))
    .limit(limit);
}

export function getTopSpendsLastWeek(limit = 10) {
  return getTopSpendsThisWeek(limit, "last");
}

// This-month actual for a budget target, matched by category OR subcategory
// name (fixed costs map to subcategories like "Mortgage", "Council Tax").
// Returns a plain object, not a Map - see getAverageVariableSpendPerMonth.
export async function getBudgetActualsThisMonth(): Promise<
  Record<string, number>
> {
  const { start, end } = monthRange();
  const rows = await db
    .select({
      category: transactions.category,
      subcategory: transactions.subcategory,
      total: sql<number>`coalesce(sum(case when ${transactions.amountPence} < 0 then -${transactions.amountPence} else 0 end), 0)`,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.isExcluded, false),
        gte(transactions.transactionDate, start),
        lte(transactions.transactionDate, end)
      )
    )
    .groupBy(transactions.category, transactions.subcategory);

  const out: Record<string, number> = {};
  for (const r of rows) {
    const amt = Number(r.total);
    if (r.category) out[r.category] = (out[r.category] ?? 0) + amt;
    if (r.subcategory) out[r.subcategory] = (out[r.subcategory] ?? 0) + amt;
  }
  return out;
}

// Apple bill transactions grouped by amount, so each recurring sub can be
// labelled over time.
export async function getAppleBillGroups() {
  const rows = await getAppleBills();
  const groups = new Map<number, { count: number; lastDate: string }>();
  for (const r of rows) {
    const key = r.amountPence;
    const g = groups.get(key);
    if (!g) groups.set(key, { count: 1, lastDate: r.transactionDate });
    else {
      g.count += 1;
      if (r.transactionDate > g.lastDate) g.lastDate = r.transactionDate;
    }
  }
  return [...groups.entries()]
    .map(([amountPence, v]) => ({ amountPence, ...v }))
    .sort((a, b) => a.amountPence - b.amountPence);
}

export async function getAppleBillTransactions() {
  return db
    .select()
    .from(transactions)
    .where(
      and(
        eq(transactions.category, "Subscriptions"),
        eq(transactions.subcategory, "Apple"),
        ne(transactions.amountPence, 0)
      )
    )
    .orderBy(desc(transactions.transactionDate));
}

// Average monthly net income from history: total positive "Income" across the
// distinct months it appears in. 0 if there's no income data yet.
export async function getAverageMonthlyIncomePence(): Promise<number> {
  const rows = await db
    .select({
      month: sql<string>`to_char(${transactions.transactionDate}::date, 'YYYY-MM')`,
      total: sql<number>`coalesce(sum(case when ${transactions.amountPence} > 0 then ${transactions.amountPence} else 0 end), 0)`,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.category, "Income"),
        eq(transactions.isExcluded, false)
      )
    )
    .groupBy(sql`1`);
  if (rows.length === 0) return 0;
  const total = rows.reduce((a, r) => a + Number(r.total), 0);
  return Math.round(total / rows.length);
}

// Everything the Outlook projection and its what-if need. Returns the base
// inputs, the per-variable-category breakdown (the editable lever) and the
// computed result for the initial server render.
// Actual spend already categorised to the Holiday 2026 fund this year
// (net of any refunds). Used to show spent vs remaining of the float.
export async function getHolidaySpentPence(): Promise<number> {
  const rows = await db
    .select({
      total: sql<number>`coalesce(sum(case when ${transactions.amountPence} < 0 then -${transactions.amountPence} else 0 end), 0)`,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.category, HOLIDAY_2026),
        eq(transactions.isExcluded, false),
        gte(transactions.transactionDate, "2026-01-01")
      )
    );
  return Number(rows[0]?.total ?? 0);
}

// Everything paid so far towards the Australia trip (no date floor - the
// flights were booked well before the trip).
export async function getAustraliaSpentPence(): Promise<number> {
  const rows = await db
    .select({
      total: sql<number>`coalesce(sum(-${transactions.amountPence}), 0)`,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.category, AUSTRALIA_TRIP),
        eq(transactions.isExcluded, false)
      )
    );
  return Math.max(0, Number(rows[0]?.total ?? 0));
}

export async function getPlannedPayments() {
  return db
    .select()
    .from(plannedPayments)
    .orderBy(asc(plannedPayments.dueDate));
}

export async function getOutlookModel() {
  const [
    startingSavedPence,
    targets,
    goalRows,
    historical,
    override,
    planned,
    holidayFundPence,
    holidaySpentPence,
    australiaFundPence,
    australiaSpentPence,
  ] = await Promise.all([
    getTotalSaved(),
    getBudgetTargets(),
    db
      .select({
        name: savingsGoals.name,
        targetPence: savingsGoals.targetPence,
      })
      .from(savingsGoals)
      .where(eq(savingsGoals.isActive, true))
      .orderBy(asc(savingsGoals.priority))
      .limit(1),
    getAverageMonthlyIncomePence(),
    getIncomeOverridePence(),
    getPlannedPayments(),
    getHolidayFundPence(),
    getHolidaySpentPence(),
    getAustraliaFundPence(),
    getAustraliaSpentPence(),
  ]);

  const sumByType = (type: string) =>
    targets
      .filter((t) => t.type === type)
      .reduce((a, t) => a + t.monthlyTargetPence, 0);

  const variableTargets = targets
    .filter((t) => t.type === "variable")
    .map((t) => ({
      id: t.id,
      category: t.category,
      monthlyTargetPence: t.monthlyTargetPence,
    }));

  const monthlyFixedPence = sumByType("fixed");
  const monthlySubscriptionPence = sumByType("subscription");
  const monthlyBufferPence = sumByType("buffer");

  const monthlyIncomePence = override ?? historical;
  const monthsRemaining = monthsUntilGoal();
  const goal = goalRows[0] ?? { name: "Savings goal", targetPence: 0 };

  // Only planned payments still ahead of us and on/before the goal date count
  // against the projection.
  const todayIso = isoDate(new Date());
  const plannedPaymentsList = planned.map((p) => ({
    id: p.id,
    name: p.name,
    amountPence: p.amountPence,
    dueDate: p.dueDate,
  }));
  const plannedTotalPence = plannedPaymentsList
    .filter((p) => p.dueDate >= todayIso && p.dueDate <= OUTLOOK_GOAL_DATE)
    .reduce((a, p) => a + p.amountPence, 0);

  const inputs = {
    startingSavedPence,
    monthlyIncomePence,
    monthlyFixedPence,
    monthlySubscriptionPence,
    monthlyBufferPence,
    variable: variableTargets.map((t) => ({
      category: t.category,
      monthlyPence: t.monthlyTargetPence,
    })),
    plannedTotalPence,
    holidayFundPence,
    holidaySpentPence,
    australiaFundPence,
    australiaSpentPence,
    monthsRemaining,
    goalTargetPence: goal.targetPence,
  };

  return {
    inputs,
    result: computeOutlook(inputs),
    variableTargets,
    plannedPayments: plannedPaymentsList,
    historicalIncomePence: historical,
    incomeIsOverridden: override != null,
    goalName: goal.name,
    goalDate: OUTLOOK_GOAL_DATE,
    todayIso,
  };
}
