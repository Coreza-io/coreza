/**
 * Coreza - Open-source trading workflow automation platform
 * Copyright (C) 2026 Coreza-io
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License v3.0.
 *
 * See the LICENSE file for details.
 */

import {
  addDays,
  addWeeks,
  addMonths,
  addYears,
  addHours,
  addMinutes,
  addSeconds,
  subDays,
  subWeeks,
  subMonths,
  subYears,
  subHours,
  subMinutes,
  subSeconds,
  format,
  parse,
  parseISO,
  differenceInDays,
  differenceInHours,
  differenceInMinutes,
  differenceInSeconds,
  differenceInWeeks,
  differenceInMonths,
  differenceInYears,
  startOfDay,
  startOfWeek,
  startOfMonth,
  startOfYear,
  endOfDay,
  endOfWeek,
  endOfMonth,
  endOfYear,
  isBefore,
  isAfter,
  isSameDay,
  isWeekend,
  getYear,
  getMonth,
  getDate,
  getDay,
  getDayOfYear,
  getWeek,
  getHours,
  getMinutes,
  getSeconds,
  isValid,
} from "date-fns";
import { toZonedTime, formatInTimeZone } from "date-fns-tz";
import {
  createSuccessOutput,
  createErrorOutput,
} from "../../utils/nodeResultHelpers";
import type { NodeResult } from "../../contracts/nodeResult";

type RegexBuildResult = { regex: RegExp } | { error: string };

type StringValidationResult =
  | { valid: true; string: string; error?: undefined }
  | { valid: false; error: string; string?: undefined };

type ArrayValidationResult =
  | { valid: true; array: any[]; error?: undefined }
  | { valid: false; error: string; array?: undefined };

type ObjectValidationResult =
  | { valid: true; object: Record<string, any>; error?: undefined }
  | { valid: false; error: string; object?: undefined };

type StrictNumberParseResult =
  | { valid: true; number: number }
  | { valid: false };

type RootCalculationResult =
  | { valid: true; number: number }
  | { valid: false; error: string };

// Strict on purpose: existing Number operations retain their historical loose
// coercion, while roots must reject values such as null, booleans, and arrays.
function parseStrictFiniteNumber(input: unknown): StrictNumberParseResult {
  if (typeof input === "number") {
    return Number.isFinite(input)
      ? { valid: true, number: input }
      : { valid: false };
  }

  if (typeof input !== "string" || input.trim() === "") {
    return { valid: false };
  }

  const number = Number(input.trim());
  return Number.isFinite(number)
    ? { valid: true, number }
    : { valid: false };
}

function calculateRoot(x: number, n: number): RootCalculationResult {
  if (x < 0 && n % 2 === 0) {
    return {
      valid: false,
      error: "Even roots of negative values have no real result",
    };
  }

  let result: number;
  if (x === 0) result = 0;
  else if (n === 1) result = x;
  else if (n === 2) result = Math.sqrt(x);
  else if (n === 3) result = Math.cbrt(x);
  else {
    const magnitude = Math.pow(Math.abs(x), 1 / n);
    result = x < 0 ? -magnitude : magnitude;
  }

  if (!Number.isFinite(result)) {
    return { valid: false, error: "Root result is not a finite number" };
  }

  return { valid: true, number: Object.is(result, -0) ? 0 : result };
}

export interface ComputeInput {
  value: any;
  operator: string;
  dataType?: string;
  arg1?: any;
  arg2?: any;
  arg3?: any;
  filterOperator?: string;
  mapSubOperation?: string;
  mapIndex?: string | number;
  extremeDirection?: string;
  extremeReturn?: string;
  // Date-specific fields
  date2?: any;
  unit?: string;
  timezone?: string;
  inputFormat?: string;
  outputFormat?: string;
  customOutputFormat?: string;
  regexFlags?: string;
  targetDay?: string;
}

export interface ComputeResult {
  success: boolean;
  data?: any;
  error?: string;
}

export class ComputeService {
  /**
   * Parse input to Date object
   */
  private static parseDate(
    input: string | Date | undefined,
    inputFormat?: string,
  ): Date {
    if (!input) {
      return new Date();
    }

    if (input instanceof Date) {
      return input;
    }

    // Try parsing with inputFormat if provided
    if (inputFormat) {
      const parsed = parse(input, inputFormat, new Date());
      if (isValid(parsed)) return parsed;
    }

    const date = new Date(input);
    if (isValid(date)) return date;

    throw new Error(`Invalid date: ${input}`);
  }

  /**
   * Parse input into numeric array for statistical operations
   */
  private static parseToNumericArray(input: any): number[] {
    if (Array.isArray(input)) {
      return input.map((v) => Number(v)).filter((n) => Number.isFinite(n));
    }

    if (typeof input === "string") {
      try {
        const parsed = JSON.parse(input);
        if (Array.isArray(parsed)) {
          return parsed.map((v) => Number(v)).filter((n) => Number.isFinite(n));
        }
      } catch {
        const parts = input.split(",").map((s) => Number(s.trim()));
        if (parts.every((n) => Number.isFinite(n))) {
          return parts;
        }
      }
    }

    const num = Number(input);
    if (Number.isFinite(num)) {
      return [num];
    }

    return [];
  }

  static compute(input: ComputeInput, preserveInput = false): NodeResult {
    try {
      const {
        value,
        operator,
        arg1,
        arg2,
        filterOperator,
        unit,
        timezone,
        inputFormat,
        outputFormat,
        customOutputFormat,
        regexFlags,
        targetDay,
        mapSubOperation,
        mapIndex,
      } = input;

      switch (operator) {
        // ============== STRING OPERATIONS ==============
        case "len": {
          if (Array.isArray(value)) {
            return createSuccessOutput(value.length);
          }
          if (typeof value === "object" && value !== null) {
            return createSuccessOutput(Object.keys(value).length);
          }
          if (typeof value === "string") {
            const looksLikeJson = /^\s*[\[{]/.test(value);
            if (looksLikeJson) {
              try {
                const parsed = JSON.parse(value);
                if (Array.isArray(parsed)) {
                  return createSuccessOutput(parsed.length);
                }
                if (parsed && typeof parsed === "object") {
                  return createSuccessOutput(Object.keys(parsed).length);
                }
              } catch {
                // Not valid JSON → fall through to string length
              }
            }
            return createSuccessOutput(value.length);
          }
          return createSuccessOutput(String(value).length);
        }

        case "substring": {
          const validation = this.validateString(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const start = Number(arg1) || 0;
          const length =
            arg2 !== undefined && arg2 !== "" ? Number(arg2) : undefined;
          const result =
            length !== undefined
              ? validation.string.substring(start, start + length)
              : validation.string.substring(start);
          return createSuccessOutput(result);
        }

        case "trim": {
          const validation = this.validateString(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          return createSuccessOutput(validation.string.trim());
        }

        case "upper": {
          const validation = this.validateString(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          return createSuccessOutput(validation.string.toUpperCase());
        }

        case "lower": {
          const validation = this.validateString(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          return createSuccessOutput(validation.string.toLowerCase());
        }

        case "replace": {
          const validation = this.validateString(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const search = String(arg1 || "");
          const replacement = String(arg2 || "");
          return createSuccessOutput(
            validation.string.split(search).join(replacement),
          );
        }

        case "split": {
          const validation = this.validateString(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const delimiter = arg1 !== undefined ? String(arg1) : ",";
          return createSuccessOutput(validation.string.split(delimiter));
        }

        case "regexTest": {
          const validation = this.validateRegexString(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const regexResult = this.buildRegex(arg1, regexFlags);
          if ("error" in regexResult) return createErrorOutput(regexResult.error);
          const { regex } = regexResult;
          return createSuccessOutput(regex.test(validation.string));
        }

        case "regexMatch": {
          const validation = this.validateRegexString(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const regexResult = this.buildRegex(arg1, regexFlags);
          if ("error" in regexResult) return createErrorOutput(regexResult.error);
          const { regex } = regexResult;

          if (regex.global) {
            return createSuccessOutput(
              Array.from(validation.string.matchAll(regex), (m) => m[0]),
            );
          }

          const match = validation.string.match(regex);
          return createSuccessOutput(
            match ? (match[1] !== undefined ? match[1] : match[0]) : null,
          );
        }

        case "regexMatchAll": {
          const validation = this.validateRegexString(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const regexResult = this.buildRegex(arg1, regexFlags, true);
          if ("error" in regexResult) return createErrorOutput(regexResult.error);
          const { regex } = regexResult;
          return createSuccessOutput(
            Array.from(validation.string.matchAll(regex), (m) => ({
              match: m[0],
              groups: m.slice(1).map((g) => g ?? null),
              index: m.index ?? -1,
            })),
          );
        }

        case "regexReplace": {
          const validation = this.validateRegexString(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const regexResult = this.buildRegex(arg1, regexFlags);
          if ("error" in regexResult) return createErrorOutput(regexResult.error);
          const { regex } = regexResult;
          return createSuccessOutput(
            validation.string.replace(regex, String(arg2 ?? "")),
          );
        }

        case "regexSplit": {
          const validation = this.validateRegexString(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const regexResult = this.buildRegex(arg1, regexFlags);
          if ("error" in regexResult) return createErrorOutput(regexResult.error);
          const { regex } = regexResult;
          return createSuccessOutput(validation.string.split(regex));
        }

        case "regexExtract": {
          const validation = this.validateRegexString(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const regexResult = this.buildRegex(arg1, regexFlags, true);
          if ("error" in regexResult) return createErrorOutput(regexResult.error);
          const { regex } = regexResult;
          return createSuccessOutput(
            Array.from(validation.string.matchAll(regex), (m) =>
              m[1] !== undefined ? m[1] : m[0],
            ),
          );
        }

        case "concat": {
          const validation = this.validateString(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const appendStr = String(arg1 || "");
          return createSuccessOutput(validation.string + appendStr);
        }

        case "startsWith": {
          const validation = this.validateString(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const prefix = String(arg1 || "");
          return createSuccessOutput(validation.string.startsWith(prefix));
        }

        case "endsWith": {
          const validation = this.validateString(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const suffix = String(arg1 || "");
          return createSuccessOutput(validation.string.endsWith(suffix));
        }

        case "contains": {
          const validation = this.validateString(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const substring = String(arg1 || "");
          return createSuccessOutput(validation.string.includes(substring));
        }

        case "isEmpty": {
          const validation = this.validateString(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          return createSuccessOutput(validation.string.trim().length === 0);
        }

        case "toJson": {
          if (typeof value !== "string") {
            return createErrorOutput("Value must be a string");
          }
          // Try standard JSON parse first
          try {
            return createSuccessOutput(JSON.parse(value));
          } catch {
            // Fall back to key-value parsing
          }

          let str = value.trim();
          if (str.startsWith("{") && str.endsWith("}")) {
            str = str.slice(1, -1).trim();
          }

          const pairs = str
            .split(",")
            .map((p) => p.trim())
            .filter((p) => p);
          const data: Record<string, any> = {};

          for (const pair of pairs) {
            const colonIndex = pair.indexOf(":");
            if (colonIndex === -1) continue;

            const key = pair.substring(0, colonIndex).trim();
            let val: any = pair.substring(colonIndex + 1).trim();

            if (!isNaN(Number(val)) && val !== "") {
              val = Number(val);
            } else if (val.toLowerCase() === "true") {
              val = true;
            } else if (val.toLowerCase() === "false") {
              val = false;
            } else if (val.toLowerCase() === "null") {
              val = null;
            }

            data[key] = val;
          }

          return createSuccessOutput(data);
        }

        // ============== NUMBER OPERATIONS ==============
        case "round": {
          const num = Number(value);
          if (isNaN(num)) return createErrorOutput("Value must be a number");
          const decimals = arg1 !== undefined && arg1 !== "" ? Number(arg1) : 0;
          const factor = Math.pow(10, decimals);
          return createSuccessOutput(Math.round(num * factor) / factor);
        }

        case "floor": {
          const num = Number(value);
          if (isNaN(num)) return createErrorOutput("Value must be a number");
          return createSuccessOutput(Math.floor(num));
        }

        case "ceil": {
          const num = Number(value);
          if (isNaN(num)) return createErrorOutput("Value must be a number");
          return createSuccessOutput(Math.ceil(num));
        }

        case "abs": {
          const num = Number(value);
          if (isNaN(num)) return createErrorOutput("Value must be a number");
          return createSuccessOutput(Math.abs(num));
        }

        case "root": {
          const parsedValue = parseStrictFiniteNumber(value);
          if (!parsedValue.valid) {
            return createErrorOutput("Value must be a finite number");
          }

          if (
            arg1 === undefined ||
            (typeof arg1 === "string" && arg1.trim() === "")
          ) {
            return createErrorOutput(
              "Root degree is required; use 2 for square root",
            );
          }

          const parsedDegree = parseStrictFiniteNumber(arg1);
          if (
            !parsedDegree.valid ||
            !Number.isSafeInteger(parsedDegree.number) ||
            parsedDegree.number < 1
          ) {
            return createErrorOutput(
              "Root degree must be a positive safe integer",
            );
          }

          const result = calculateRoot(
            parsedValue.number,
            parsedDegree.number,
          );
          if (!result.valid) {
            return createErrorOutput(result.error);
          }

          return createSuccessOutput(result.number);
        }

        case "add": {
          const num = Number(value);
          const addend = Number(arg1);
          if (isNaN(num) || isNaN(addend))
            return createErrorOutput("Both values must be numbers");
          return createSuccessOutput(num + addend);
        }

        case "subtract": {
          const num = Number(value);
          const subtrahend = Number(arg1);
          if (isNaN(num) || isNaN(subtrahend))
            return createErrorOutput("Both values must be numbers");
          return createSuccessOutput(num - subtrahend);
        }

        case "multiply": {
          const num = Number(value);
          const multiplier = Number(arg1);
          if (isNaN(num) || isNaN(multiplier))
            return createErrorOutput("Both values must be numbers");
          return createSuccessOutput(num * multiplier);
        }

        case "divide": {
          const num = Number(value);
          const divisor = Number(arg1);
          if (isNaN(num) || isNaN(divisor))
            return createErrorOutput("Both values must be numbers");
          if (divisor === 0) return createErrorOutput("Cannot divide by zero");
          return createSuccessOutput(num / divisor);
        }

        case "modulo": {
          const num = Number(value);
          const divisor = Number(arg1);
          if (isNaN(num) || isNaN(divisor))
            return createErrorOutput("Both values must be numbers");
          if (divisor === 0) return createErrorOutput("Cannot modulo by zero");
          return createSuccessOutput(num % divisor);
        }

        case "toString": {
          return createSuccessOutput(String(value));
        }

        // ============== DATETIME OPERATIONS ==============
        case "formatDate": {
          const selectedInputFormat = String(inputFormat || "auto");
          let date: Date;

          switch (selectedInputFormat) {
            case "timestamp_ms":
              date = new Date(Number(value));
              break;
            case "timestamp_s":
              date = new Date(Number(value) * 1000);
              break;
            case "DD/MM/YYYY": {
              const [d, m, y] = String(value).split("/");
              date = new Date(`${y}-${m}-${d}`);
              break;
            }
            case "MM/DD/YYYY": {
              const [m, d, y] = String(value).split("/");
              date = new Date(`${y}-${m}-${d}`);
              break;
            }
            default:
              date = new Date(value);
          }

          if (isNaN(date.getTime()))
            return createErrorOutput(
              "Invalid date value for the specified input format",
            );

          const selectedOutputFormat = String(
            outputFormat || "YYYY-MM-DD HH:mm:ss",
          );

          if (selectedOutputFormat === "iso") {
            return createSuccessOutput(date.toISOString());
          }

          if (selectedOutputFormat === "timestamp_ms") {
            return createSuccessOutput(date.getTime());
          }

          if (selectedOutputFormat === "timestamp_s") {
            return createSuccessOutput(Math.floor(date.getTime() / 1000));
          }

          const formatStr =
            selectedOutputFormat === "custom"
              ? String(customOutputFormat || "YYYY-MM-DD HH:mm:ss")
              : selectedOutputFormat;

          const pad = (n: number) => n.toString().padStart(2, "0");
          const months = [
            "Jan",
            "Feb",
            "Mar",
            "Apr",
            "May",
            "Jun",
            "Jul",
            "Aug",
            "Sep",
            "Oct",
            "Nov",
            "Dec",
          ];
          const formatted = formatStr
            .replace("YYYY", date.getFullYear().toString())
            .replace("MMM", months[date.getMonth()])
            .replace("MM", pad(date.getMonth() + 1))
            .replace("DD", pad(date.getDate()))
            .replace("HH", pad(date.getHours()))
            .replace("mm", pad(date.getMinutes()))
            .replace("ss", pad(date.getSeconds()));

          return createSuccessOutput(formatted);
        }

        case "addDays": {
          const date = new Date(value);
          if (isNaN(date.getTime()))
            return createErrorOutput("Invalid date value");
          const days = Number(arg1) || 0;
          date.setDate(date.getDate() + days);
          return createSuccessOutput(date.toISOString());
        }

        case "subtractDays": {
          const date = new Date(value);
          if (isNaN(date.getTime()))
            return createErrorOutput("Invalid date value");
          const days = Number(arg1) || 0;
          date.setDate(date.getDate() - days);
          return createSuccessOutput(date.toISOString());
        }

        case "getYear": {
          const date = new Date(value);
          if (isNaN(date.getTime()))
            return createErrorOutput("Invalid date value");
          return createSuccessOutput(date.getFullYear());
        }

        case "getMonth": {
          const date = new Date(value);
          if (isNaN(date.getTime()))
            return createErrorOutput("Invalid date value");
          return createSuccessOutput(date.getMonth() + 1);
        }

        case "getDay": {
          const date = new Date(value);
          if (isNaN(date.getTime()))
            return createErrorOutput("Invalid date value");
          return createSuccessOutput(date.getDate());
        }

        case "getHour": {
          const date = new Date(value);
          if (isNaN(date.getTime()))
            return createErrorOutput("Invalid date value");
          return createSuccessOutput(date.getHours());
        }

        case "getMinute": {
          const date = new Date(value);
          if (isNaN(date.getTime()))
            return createErrorOutput("Invalid date value");
          return createSuccessOutput(date.getMinutes());
        }

        case "toTimestamp": {
          const date = new Date(value);
          if (isNaN(date.getTime()))
            return createErrorOutput("Invalid date value");
          return createSuccessOutput(date.getTime());
        }

        // ============== ADVANCED DATE OPERATIONS (from DateService) ==============
        case "now": {
          const formatStr = arg1 || "yyyy-MM-dd HH:mm:ss";
          const tz = input.timezone;
          if (tz) {
            return createSuccessOutput(
              formatInTimeZone(new Date(), tz, formatStr),
            );
          }
          return createSuccessOutput(format(new Date(), formatStr));
        }

        case "addTime": {
          const date = this.parseDate(value);
          const amount = Number(arg1) || 0;
          const unitValue = input.unit || "days";

          let result: Date;
          switch (unitValue) {
            case "second":
              result = addSeconds(date, amount);
              break;
            case "minute":
              result = addMinutes(date, amount);
              break;
            case "hour":
              result = addHours(date, amount);
              break;
            case "day":
              result = addDays(date, amount);
              break;
            case "week":
              result = addWeeks(date, amount);
              break;
            case "month":
              result = addMonths(date, amount);
              break;
            case "year":
              result = addYears(date, amount);
              break;
            default:
              return createErrorOutput(`Invalid unit: ${unitValue}`);
          }

          return createSuccessOutput(result);
        }

        case "subtractTime": {
          const date = this.parseDate(value);
          const amount = Number(arg1) || 0;
          const unitValue = input.unit || "days";

          let result: Date;
          switch (unitValue) {
            case "second":
              result = subSeconds(date, amount);
              break;
            case "minute":
              result = subMinutes(date, amount);
              break;
            case "hour":
              result = subHours(date, amount);
              break;
            case "day":
              result = subDays(date, amount);
              break;
            case "week":
              result = subWeeks(date, amount);
              break;
            case "month":
              result = subMonths(date, amount);
              break;
            case "year":
              result = subYears(date, amount);
              break;
            default:
              return createErrorOutput(`Invalid unit: ${unitValue}`);
          }

          return createSuccessOutput(result);
        }

        case "difference": {
          const date1 = this.parseDate(value);
          const date2 = this.parseDate(input.date2);
          const unitValue = input.unit;

          let result: number;
          switch (unitValue) {
            case "second":
              result = differenceInSeconds(date1, date2);
              break;
            case "minute":
              result = differenceInMinutes(date1, date2);
              break;
            case "hour":
              result = differenceInHours(date1, date2);
              break;
            case "day":
              result = differenceInDays(date1, date2);
              break;
            case "week":
              result = differenceInWeeks(date1, date2);
              break;
            case "month":
              result = differenceInMonths(date1, date2);
              break;
            case "year":
              result = differenceInYears(date1, date2);
              break;
            default:
              return createErrorOutput(`Invalid unit: ${unitValue}`);
          }

          return createSuccessOutput(Math.abs(result));
        }

        case "startOf": {
          const date = this.parseDate(value);
          const unitValue = input.unit || "day";

          let result: Date;
          switch (unitValue) {
            case "day":
              result = startOfDay(date);
              break;
            case "week":
              result = startOfWeek(date);
              break;
            case "month":
              result = startOfMonth(date);
              break;
            case "year":
              result = startOfYear(date);
              break;
            default:
              return createErrorOutput(`Invalid unit: ${unitValue}`);
          }

          return createSuccessOutput(result);
        }

        case "endOf": {
          const date = this.parseDate(value, input.inputFormat);
          const unitValue = input.unit || "day";

          let result: Date;
          switch (unitValue) {
            case "day":
              result = endOfDay(date);
              break;
            case "week":
              result = endOfWeek(date);
              break;
            case "month":
              result = endOfMonth(date);
              break;
            case "year":
              result = endOfYear(date);
              break;
            default:
              return createErrorOutput(`Invalid unit: ${unitValue}`);
          }

          return createSuccessOutput(result);
        }

        case "isBefore": {
          const date1 = this.parseDate(value, input.inputFormat);
          const date2 = this.parseDate(input.date2);
          return createSuccessOutput(isBefore(date1, date2));
        }

        case "isAfter": {
          const date1 = this.parseDate(value, input.inputFormat);
          const date2 = this.parseDate(input.date2);
          return createSuccessOutput(isAfter(date1, date2));
        }

        case "isSameDay": {
          const date1 = this.parseDate(value, input.inputFormat);
          const date2 = this.parseDate(input.date2);
          return createSuccessOutput(isSameDay(date1, date2));
        }

        case "isWeekend": {
          const date = this.parseDate(value, input.inputFormat);
          return createSuccessOutput(isWeekend(date));
        }

        case "isDayOfWeek": {
          const date = this.parseDate(value, input.inputFormat);
          const targetDayNum = parseInt(input.targetDay ?? "1", 10);

          if (
            Number.isNaN(targetDayNum) ||
            targetDayNum < 0 ||
            targetDayNum > 6
          ) {
            return createErrorOutput(`Invalid target day: ${input.targetDay}`);
          }

          const actualDay = getDay(date);
          const dayNames = [
            "Sunday",
            "Monday",
            "Tuesday",
            "Wednesday",
            "Thursday",
            "Friday",
            "Saturday",
          ];

          return createSuccessOutput({
            isMatch: actualDay === targetDayNum,
            dayName: dayNames[actualDay],
            targetDayName: dayNames[targetDayNum],
          });
        }

        case "convertTimezone": {
          const date = this.parseDate(value, input.inputFormat);
          const tz = input.timezone || "UTC";
          const formatStr = arg1 || "yyyy-MM-dd HH:mm:ss";

          const zonedDate = toZonedTime(date, tz);
          return createSuccessOutput(format(zonedDate, formatStr));
        }

        case "extract": {
          const date = this.parseDate(value);
          const component = input.unit || "year";

          let result: number;
          switch (component) {
            case "year":
              result = getYear(date);
              break;
            case "month":
              result = getMonth(date) + 1;
              break;
            case "day":
              result = getDate(date);
              break;
            case "hour":
              result = getHours(date);
              break;
            case "minute":
              result = getMinutes(date);
              break;
            case "second":
              result = getSeconds(date);
              break;
            default:
              return createErrorOutput(`Invalid component: ${component}`);
          }

          return createSuccessOutput(result);
        }

        // ============== ARRAY OPERATIONS ==============
        case "arrayLength": {
          const validation = this.validateArray(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          return createSuccessOutput(validation.array.length);
        }

        case "push": {
          const validation = this.validateArray(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const arr = [...validation.array];
          const item = this.parseValue(arg1);
          arr.push(item);
          return createSuccessOutput(arr);
        }

        case "pop": {
          const validation = this.validateArray(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const arr = [...validation.array];
          const popped = arr.pop();
          return createSuccessOutput({ array: arr, popped });
        }

        case "shift": {
          const validation = this.validateArray(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const arr = [...validation.array];
          const shifted = arr.shift();
          return createSuccessOutput({ array: arr, shifted });
        }

        case "unshift": {
          const validation = this.validateArray(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const arr = [...validation.array];
          const item = this.parseValue(arg1);
          arr.unshift(item);
          return createSuccessOutput(arr);
        }

        case "arrayConcat": {
          const validation1 = this.validateArray(value);
          if (!validation1.valid) return createErrorOutput(validation1.error);
          const validation2 = this.validateArray(arg1);
          if (!validation2.valid)
            return createErrorOutput("Second value must be an array");
          return createSuccessOutput([
            ...validation1.array,
            ...validation2.array,
          ]);
        }

        case "slice": {
          const validation = this.validateArray(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const start = arg1 !== undefined && arg1 !== "" ? Number(arg1) : 0;
          const end =
            arg2 !== undefined && arg2 !== "" ? Number(arg2) : undefined;
          return createSuccessOutput(validation.array.slice(start, end));
        }

        case "reverse": {
          const validation = this.validateArray(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          return createSuccessOutput([...validation.array].reverse());
        }

        case "sort": {
          const validation = this.validateArray(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const arr = [...validation.array];
          const order = String(arg1 || "asc").toLowerCase();
          arr.sort((a, b) => {
            if (typeof a === "number" && typeof b === "number") {
              return order === "desc" ? b - a : a - b;
            }
            const strA = String(a);
            const strB = String(b);
            return order === "desc"
              ? strB.localeCompare(strA)
              : strA.localeCompare(strB);
          });
          return createSuccessOutput(arr);
        }

        case "unique": {
          const validation = this.validateArray(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const uniqueArr = [
            ...new Set(
              validation.array.map((item) =>
                typeof item === "object" ? JSON.stringify(item) : item,
              ),
            ),
          ].map((item) => {
            try {
              return JSON.parse(item as string);
            } catch {
              return item;
            }
          });
          return createSuccessOutput(uniqueArr);
        }

        case "flatten": {
          const validation = this.validateArray(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          return createSuccessOutput(validation.array.flat(Infinity));
        }

        case "first": {
          const validation = this.validateArray(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          return createSuccessOutput(validation.array[0] ?? null);
        }

        case "last": {
          const validation = this.validateArray(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          return createSuccessOutput(
            validation.array[validation.array.length - 1] ?? null,
          );
        }

        case "getIndex": {
          const validation = this.validateArray(value);
          if (!validation.valid) return createErrorOutput(validation.error);

          const index =
            (typeof arg1 === "number" || typeof arg1 === "string") &&
            String(arg1).trim() !== ""
              ? Number(arg1)
              : Number.NaN;
          if (!Number.isFinite(index) || !Number.isInteger(index)) {
            return createErrorOutput("Index is required and must be an integer");
          }

          return createSuccessOutput(validation.array.at(index) ?? null);
        }

        case "arrayContains": {
          const validation = this.validateArray(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const item = this.parseValue(arg1);
          const found = validation.array.some((el) => {
            if (typeof el === "object" && typeof item === "object") {
              return JSON.stringify(el) === JSON.stringify(item);
            }
            return el === item;
          });
          return createSuccessOutput(found);
        }

        case "arrayIsEmpty": {
          const validation = this.validateArray(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          return createSuccessOutput(validation.array.length === 0);
        }

        case "join": {
          const validation = this.validateArray(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const delimiter = arg1 !== undefined ? String(arg1) : ",";
          return createSuccessOutput(validation.array.join(delimiter));
        }

        // ============== STATISTICAL OPERATIONS (from MathService) ==============
        case "avg": {
          const values = this.parseToNumericArray(value);
          if (values.length === 0)
            return createErrorOutput("Cannot calculate average of empty array");
          return createSuccessOutput(
            values.reduce((sum, v) => sum + v, 0) / values.length,
          );
        }

        case "sum": {
          const values = this.parseToNumericArray(value);
          return createSuccessOutput(values.reduce((sum, v) => sum + v, 0));
        }

        case "min": {
          const values = this.parseToNumericArray(value);
          if (values.length === 0)
            return createErrorOutput("Cannot find min of empty array");
          return createSuccessOutput(Math.min(...values));
        }

        case "max": {
          const values = this.parseToNumericArray(value);
          if (values.length === 0)
            return createErrorOutput("Cannot find max of empty array");
          return createSuccessOutput(Math.max(...values));
        }

        case "count": {
          const values = this.parseToNumericArray(value);
          return createSuccessOutput(values.length);
        }

        case "median": {
          const values = this.parseToNumericArray(value);
          if (values.length === 0)
            return createErrorOutput("Cannot calculate median of empty array");
          const sorted = [...values].sort((a, b) => a - b);
          const mid = Math.floor(sorted.length / 2);
          const medianValue =
            sorted.length % 2 === 0
              ? (sorted[mid - 1] + sorted[mid]) / 2
              : sorted[mid];
          return createSuccessOutput(medianValue);
        }

        case "std": {
          const values = this.parseToNumericArray(value);
          if (values.length === 0)
            return createErrorOutput("Cannot calculate std of empty array");
          const avg = values.reduce((sum, v) => sum + v, 0) / values.length;
          const squaredDiffs = values.map((v) => Math.pow(v - avg, 2));
          const variance =
            squaredDiffs.reduce((sum, v) => sum + v, 0) / values.length;
          return createSuccessOutput(Math.sqrt(variance));
        }

        case "find": {
          const validation = this.validateArray(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const propertyName = String(arg1 || "");
          const matchValue = this.parseValue(arg2);
          const operatorValue = String(input.filterOperator || "===");
          const found = validation.array.find((item) => {
            if (item && typeof item === "object") {
              const itemValue = item[propertyName];
              return this.compareValues(itemValue, operatorValue, matchValue);
            }
            return false;
          });
          return createSuccessOutput(found ?? null);
        }

        case "filter": {
          const validation = this.validateArray(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const propertyName = String(arg1 || "");
          const matchValue = this.parseValue(arg2);
          const operatorValue = String(input.filterOperator || "===");
          const filtered = validation.array.filter((item) => {
            if (item && typeof item === "object") {
              const itemValue = item[propertyName];
              return this.compareValues(itemValue, operatorValue, matchValue);
            }
            return false;
          });
          return createSuccessOutput(filtered);
        }

        case "map": {
          const validation = this.validateArray(value);
          if (!validation.valid) return createErrorOutput(validation.error);

          const subOp = String(
            input.mapSubOperation || arg1 || "",
          ).toLowerCase();
          const subArg = arg2;
          const mapIndexRaw = input.mapIndex;
          const pickIndex =
            mapIndexRaw !== undefined && mapIndexRaw !== ""
              ? Number(mapIndexRaw)
              : undefined;

          const mapped = validation.array.map((item) => {
            switch (subOp) {
              case "split": {
                const delimiter =
                  subArg !== undefined && subArg !== "" ? String(subArg) : ",";
                const parts = String(item).split(delimiter);
                return pickIndex !== undefined
                  ? (parts[pickIndex] ?? null)
                  : parts;
              }
              case "upper":
                return String(item).toUpperCase();
              case "lower":
                return String(item).toLowerCase();
              case "trim":
                return String(item).trim();
              case "substring": {
                const start = subArg !== undefined ? Number(subArg) : 0;
                const len = pickIndex !== undefined ? pickIndex : undefined;
                return String(item).substring(
                  start,
                  len !== undefined ? start + len : undefined,
                );
              }
              case "replace": {
                const [search, replacement] = String(subArg || "")
                  .split("->")
                  .map((segment) => segment.trim());
                return String(item).replace(search || "", replacement || "");
              }
              case "getproperty": {
                if (item && typeof item === "object") {
                  return this.getNestedValue(item, String(subArg || ""));
                }
                return null;
              }
              case "tostring":
                return String(item);
              case "tonumber":
                return Number(item);
              case "round":
                return Math.round(Number(item));
              case "floor":
                return Math.floor(Number(item));
              case "ceil":
                return Math.ceil(Number(item));
              default:
                return item;
            }
          });

          return createSuccessOutput(mapped);
        }

        // ============== OBJECT OPERATIONS ==============
        case "keys": {
          const validation = this.validateObject(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          return createSuccessOutput(Object.keys(validation.object));
        }

        case "values": {
          const validation = this.validateObject(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          return createSuccessOutput(Object.values(validation.object));
        }

        case "entries": {
          const validation = this.validateObject(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          return createSuccessOutput(Object.entries(validation.object));
        }

        case "getProperty": {
          const validation = this.validateObject(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const path = String(arg1 || "");
          const parsedPath = this.parseSafePath(path);
          if ("error" in parsedPath) return createErrorOutput(parsedPath.error);
          const data = this.getNestedValue(validation.object, path);
          return createSuccessOutput(data);
        }

        case "setProperty": {
          const validation = this.validateObject(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const obj = { ...validation.object };
          const path = String(arg1 || "");
          const parsedPath = this.parseSafePath(path);
          if ("error" in parsedPath) return createErrorOutput(parsedPath.error);
          const newValue = this.parseValue(arg2);
          this.setNestedValue(obj, parsedPath.keys, newValue, preserveInput);
          return createSuccessOutput(obj);
        }

        case "deleteProperty": {
          const validation = this.validateObject(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const obj = { ...validation.object };
          const path = String(arg1 || "");
          const parsedPath = this.parseSafePath(path);
          if ("error" in parsedPath) return createErrorOutput(parsedPath.error);
          this.deleteNestedValue(obj, parsedPath.keys, preserveInput);
          return createSuccessOutput(obj);
        }

        case "hasProperty": {
          const validation = this.validateObject(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const path = String(arg1 || "");
          const data = this.getNestedValue(validation.object, path);
          return createSuccessOutput(data !== undefined);
        }

        case "merge": {
          const validation1 = this.validateObject(value);
          if (!validation1.valid) return createErrorOutput(validation1.error);
          const validation2 = this.validateObject(arg1);
          if (!validation2.valid)
            return createErrorOutput("Second value must be an object");
          return createSuccessOutput({
            ...validation1.object,
            ...validation2.object,
          });
        }

        case "pick": {
          const validation = this.validateObject(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const keys = String(arg1 || "")
            .split(",")
            .map((k) => k.trim())
            .filter(Boolean);
          const data: Record<string, any> = {};
          for (const key of keys) {
            if (key in validation.object) {
              data[key] = validation.object[key];
            }
          }
          return createSuccessOutput(data);
        }

        case "omit": {
          const validation = this.validateObject(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          const obj = { ...validation.object };
          const keys = String(arg1 || "")
            .split(",")
            .map((k) => k.trim())
            .filter(Boolean);
          for (const key of keys) {
            delete obj[key];
          }
          return createSuccessOutput(obj);
        }

        case "objectIsEmpty": {
          const validation = this.validateObject(value);
          if (!validation.valid) return createErrorOutput(validation.error);
          return createSuccessOutput(
            Object.keys(validation.object).length === 0,
          );
        }

        case "extremeByValue": {
          const validation = this.validateObject(value);
          if (!validation.valid) return createErrorOutput(validation.error);

          const entries = Object.entries(validation.object);
          if (entries.length === 0) {
            return createErrorOutput("Object cannot be empty");
          }

          const direction = input.extremeDirection === "min" ? "min" : "max";
          const returnType = ["value", "entry"].includes(
            input.extremeReturn ?? "",
          )
            ? input.extremeReturn
            : "key";
          const extreme = entries
            .filter(([, entryValue]) => {
              const isNumericType =
                typeof entryValue === "number" ||
                (typeof entryValue === "string" && entryValue.trim() !== "");
              return isNumericType && Number.isFinite(Number(entryValue));
            })
            .reduce<{ key: string; value: number } | undefined>(
              (current, [key, entryValue]) => {
                const numericValue = Number(entryValue);
                if (
                  current === undefined ||
                  (direction === "max"
                    ? numericValue > current.value
                    : numericValue < current.value)
                ) {
                  return { key, value: numericValue };
                }
                return current;
              },
              undefined,
            );

          if (!extreme) {
            return createErrorOutput("Object does not contain numeric values");
          }
          if (returnType === "value") {
            return createSuccessOutput(extreme.value);
          }
          if (returnType === "entry") {
            return createSuccessOutput(extreme);
          }
          return createSuccessOutput(extreme.key);
        }

        default:
          return createErrorOutput(`Unsupported operator: ${operator}`);
      }
    } catch (err: any) {
      return createErrorOutput(err);
    }
  }

  // Helper: Validate and convert value to array (strict)
  private static validateArray(
    value: any,
  ): ArrayValidationResult {
    if (Array.isArray(value)) {
      return { valid: true, array: value };
    }
    if (typeof value === "string") {
      try {
        const parsed = JSON.parse(value);
        if (Array.isArray(parsed)) {
          return { valid: true, array: parsed };
        }
      } catch {
        // Not valid JSON
      }
    }
    return { valid: false, error: "Value must be an array" };
  }

  // Helper: Validate and convert value to object (strict)
  private static validateObject(
    value: any,
  ): ObjectValidationResult {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return { valid: true, object: value };
    }
    if (typeof value === "string") {
      try {
        const parsed = JSON.parse(value);
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          !Array.isArray(parsed)
        ) {
          return { valid: true, object: parsed };
        }
      } catch {
        // Not valid JSON
      }
    }
    return { valid: false, error: "Value must be an object" };
  }

  private static readonly MAX_REGEX_PATTERN_LENGTH = 2 * 1024;
  private static readonly MAX_REGEX_VALUE_LENGTH = 256 * 1024;

  private static buildRegex(
    patternValue: unknown,
    flagsValue: unknown,
    forceGlobal = false,
  ): RegexBuildResult {
    const pattern = String(patternValue ?? "");
    if (!pattern) return { error: "Pattern (arg1) is required" };
    if (pattern.length > this.MAX_REGEX_PATTERN_LENGTH) {
      return { error: "Regex pattern exceeds 2 KB limit" };
    }

    let flags = String(flagsValue ?? "").trim();
    if (!/^[gimsu]*$/.test(flags)) {
      return { error: "Invalid regex flags. Supported flags: g, i, m, s, u" };
    }
    if (new Set(flags).size !== flags.length) {
      return { error: "Regex flags cannot contain duplicates" };
    }
    if (forceGlobal && !flags.includes("g")) flags += "g";

    try {
      return { regex: new RegExp(pattern, flags) };
    } catch (e) {
      return {
        error: `Invalid regex: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  }

  private static validateRegexString(
    value: any,
  ): StringValidationResult {
    const validation = this.validateString(value);
    if (!validation.valid) return validation;
    if (validation.string.length > this.MAX_REGEX_VALUE_LENGTH) {
      return { error: "Regex input value exceeds 256 KB limit", valid: false };
    }
    return validation;
  }

  // Helper: Validate value is a string (strict)
  private static validateString(
    value: any,
  ): StringValidationResult {
    if (typeof value === "string") {
      return { valid: true, string: value };
    }
    return { valid: false, error: "Value must be a string" };
  }

  // Helper: Parse value (try JSON first)
  private static parseValue(value: any): any {
    if (typeof value === "string") {
      try {
        return JSON.parse(value);
      } catch {
        // Return as string
      }
    }
    return value;
  }

  // Helper: Compare two values with support for common operators
  private static compareValues(
    itemValue: any,
    operator: string,
    matchValue: any,
  ): boolean {
    const normalizedOperator = operator || "===";

    const toNumber = (val: any) => {
      const num = Number(val);
      return Number.isNaN(num) ? null : num;
    };

    const toStringValue = (val: any) =>
      val === undefined || val === null ? "" : String(val);

    switch (normalizedOperator) {
      case "===":
        return this.areValuesEqual(itemValue, matchValue);
      case "!==":
        return !this.areValuesEqual(itemValue, matchValue);
      case ">": {
        const left = toNumber(itemValue);
        const right = toNumber(matchValue);
        return left !== null && right !== null ? left > right : false;
      }
      case ">=": {
        const left = toNumber(itemValue);
        const right = toNumber(matchValue);
        return left !== null && right !== null ? left >= right : false;
      }
      case "<": {
        const left = toNumber(itemValue);
        const right = toNumber(matchValue);
        return left !== null && right !== null ? left < right : false;
      }
      case "<=": {
        const left = toNumber(itemValue);
        const right = toNumber(matchValue);
        return left !== null && right !== null ? left <= right : false;
      }
      case "contains": {
        if (itemValue === undefined || itemValue === null) return false;
        if (Array.isArray(itemValue)) {
          return itemValue.some((entry) =>
            this.areValuesEqual(entry, matchValue),
          );
        }
        return toStringValue(itemValue).includes(toStringValue(matchValue));
      }
      case "does_not_contain": {
        return !this.compareValues(itemValue, "contains", matchValue);
      }
      case "starts_with": {
        return toStringValue(itemValue).startsWith(toStringValue(matchValue));
      }
      case "ends_with": {
        return toStringValue(itemValue).endsWith(toStringValue(matchValue));
      }
      case "is_empty": {
        if (itemValue === undefined || itemValue === null) return true;
        if (typeof itemValue === "string") return itemValue.length === 0;
        if (Array.isArray(itemValue)) return itemValue.length === 0;
        if (typeof itemValue === "object")
          return Object.keys(itemValue).length === 0;
        return false;
      }
      case "is_not_empty": {
        return !this.compareValues(itemValue, "is_empty", matchValue);
      }
      case "matches_regex": {
        try {
          const regex = new RegExp(toStringValue(matchValue));
          return regex.test(toStringValue(itemValue));
        } catch {
          return false;
        }
      }
      default:
        return this.areValuesEqual(itemValue, matchValue);
    }
  }

  private static areValuesEqual(a: any, b: any): boolean {
    if (typeof a === "object" && typeof b === "object") {
      try {
        return JSON.stringify(a) === JSON.stringify(b);
      } catch {
        return false;
      }
    }
    return a === b;
  }

  private static isUnsafePathSegment(segment: string): boolean {
    return segment === "__proto__" || segment === "prototype" || segment === "constructor";
  }

  private static parseSafePath(path: string): { keys: string[] } | { error: string } {
    const keys = String(path).split(".");
    if (keys.length === 0 || keys.some((k) => k.length === 0)) {
      return { error: "Invalid property path" };
    }
    if (keys.some((k) => this.isUnsafePathSegment(k))) {
      return { error: "Unsafe property path" };
    }
    return { keys };
  }

  // Helper: Get nested value from object
  private static getNestedValue(obj: any, path: string): any {
    const parsed = this.parseSafePath(path);
    if ("error" in parsed) return undefined;
    const { keys } = parsed;
    let current = obj;
    for (const key of keys) {
      if (current === null || current === undefined) return undefined;
      current = current[key];
    }
    return current;
  }

  // Copy only the edited path. Upstream outputs may share objects with a live broker.
  private static copyPropertyContainer(value: unknown): unknown {
    if (Array.isArray(value)) return Object.assign(new Array(value.length), value);
    if (value instanceof Date) return Object.assign(new Date(value.getTime()), value);
    return value !== null && typeof value === "object" ? { ...value } : value;
  }

  private static setNestedValue(obj: any, keys: readonly string[], value: any, preserveInput: boolean): void {
    let current = obj;
    for (let i = 0; i < keys.length - 1; i++) {
      const key = keys[i];
      if (!(key in current) || typeof current[key] !== "object") {
        current[key] = {};
      } else if (preserveInput) {
        current[key] = this.copyPropertyContainer(current[key]);
      }
      current = current[key];
    }
    current[keys[keys.length - 1]] = value;
  }

  private static deleteNestedValue(obj: any, keys: readonly string[], preserveInput: boolean): void {
    let current = obj;
    for (let i = 0; i < keys.length - 1; i++) {
      const key = keys[i];
      if (!(key in current)) return;
      if (preserveInput) current[key] = this.copyPropertyContainer(current[key]);
      current = current[key];
    }
    delete current[keys[keys.length - 1]];
  }
}
