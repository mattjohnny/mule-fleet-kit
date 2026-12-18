/** A business day as its calendar date, `YYYY-MM-DD`. */
export type BusinessDay = string;
/**
 * The business day an instant belongs to: 4 a.m. to 4 a.m. Toronto time, so a
 * sale or a punch after midnight belongs to the day before. Uses the stored
 * Date value or numeric epoch milliseconds, including fractions. Throws
 * RangeError for a business day outside 1000-01-01 through 9999-12-31.
 */
export declare function businessDayOf(instant: Date | number): BusinessDay;
/** The instants a business day covers: `start` inclusive, `end` exclusive. */
export interface BusinessDayBounds {
    /** 4 a.m. Toronto time on the business day's own date. */
    readonly start: Date;
    /** 4 a.m. Toronto time on the next calendar date: the next business day's start. */
    readonly end: Date;
}
/**
 * The instants a business day covers, `[start, end)`: 4 a.m. Toronto time on
 * the day's own date up to 4 a.m. Toronto time on the next date. The exact
 * inverse of {@link businessDayOf}: every instant in the window belongs to
 * `day`, and `end` belongs to the next business day. Under today's Toronto
 * rules the window is 24 hours except across a daylight-saving change, when
 * it is 23 (March) or 25 (November) hours long. Historical offsets can
 * change by a fraction of an hour.
 *
 * Each boundary is found by reading Toronto's wall clock, never by taking
 * four hours off an instant, and each call returns new `Date` objects.
 *
 * Takes 1000-01-01 to 9999-12-30: four-digit years, and an `end` that is
 * itself a four-digit business day.
 */
export declare function businessDayBounds(day: BusinessDay): BusinessDayBounds;
/** One period: its number in the fiscal year and its first and last business days. */
export interface Period {
    readonly period: number;
    /** The first business day, a Tuesday. */
    readonly start: BusinessDay;
    /** The last business day, inclusive: a Monday. */
    readonly end: BusinessDay;
}
/** A fiscal year: thirteen periods, named by the calendar year it ends in. */
export interface FiscalYear {
    readonly fiscalYear: number;
    readonly periods: readonly Period[];
}
/**
 * Pre-fill a fiscal year from P1's first day: thirteen straight 28-day periods,
 * Tuesday to Monday, 364 days in all. An Ops user confirms or changes the
 * dates; this is only the starting point.
 */
export declare function prefillFiscalYear(p1Start: BusinessDay): FiscalYear;
/**
 * Add the 53rd week to a fiscal year: P13 ends seven days later and nothing
 * else moves. An Ops user's deliberate choice, made before P13 starts; never
 * automatic. Refuses a year whose P13 is already longer than four weeks.
 */
export declare function addWeek53(year: FiscalYear): FiscalYear;
/** A period as {@link periodOf} answers it: which fiscal year, which period, its dates. */
export interface CalendarPeriod extends Period {
    readonly fiscalYear: number;
}
/**
 * The period a business day falls in, for a given calendar (one fiscal year or
 * several), or `undefined` when the calendar does not cover that day. Turn an
 * instant into a business day with {@link businessDayOf} first. Refuses a
 * calendar whose periods or fiscal years overlap or leave a gap inside a year.
 */
export declare function periodOf(day: BusinessDay, calendar: FiscalYear | readonly FiscalYear[]): CalendarPeriod | undefined;
